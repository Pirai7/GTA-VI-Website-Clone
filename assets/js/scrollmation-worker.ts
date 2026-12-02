import './handlers';

import type { startInactiveSpan, Span } from '@sentry/nextjs';

import { PreloadController, PreloadControllerState } from '@foundry/scrollmation/preload-controller';
import { ScrollmationImpl, ScrollmationImplProps } from './types';
import { getDescription, MP4FileSink } from './utils';
import { expose, ProxyMarked } from 'comlink';

import * as MP4Box from 'mp4box';

const SpanStatus = {
    SPAN_STATUS_UNSET: 0,
    SPAN_STATUS_OK: 1,
    SPAN_STATUS_ERROR: 2,
} as const;

export type StartSpanOptions = Omit<Parameters<typeof startInactiveSpan>[0], 'parentSpan'>;
export type ExtendedSpan = Span & {
    startChildSpan: (opts: StartSpanOptions) => Promise<ExtendedSpan>;
};
export type StartSpan = (opts: StartSpanOptions) => Promise<ExtendedSpan> & ProxyMarked;

export type RemoteScrollmationImplProps = ScrollmationImplProps & {
    quiet?: boolean;
    cacheKey?: string;
    canvas: OffscreenCanvas;
};

export class RemoteScrollmation implements ScrollmationImpl {
    public enabled: boolean = false;
    public videoSrc: string;

    private id: string;
    private quiet?: boolean;
    private cacheKey?: string;
    private preload?: boolean;
    private lastProgress: number = 0;
    private preloadController?: PreloadController;
    private canvasCtx: OffscreenCanvasRenderingContext2D | null;
    private abortController: AbortController = new AbortController();
    private frames: VideoFrame[] = [];
    private complete: boolean = false;
    private startSpan: StartSpan;
    private parentSpan?: ExtendedSpan;
    private version: number = 0;

    constructor(
        { id, quiet, videoSrc, cacheKey, canvas }: RemoteScrollmationImplProps,
        preload: PreloadController | boolean,
        startSpan: StartSpan,
    ) {
        this.id = id;
        this.quiet = quiet;
        this.videoSrc = videoSrc;
        this.cacheKey = cacheKey;
        this.canvasCtx = canvas.getContext('2d')!;
        this.startSpan = startSpan;

        if (typeof preload === 'boolean') {
            this.preload = preload;

            if (this.preload) {
                this.loadVideo();
            }
        } else if (preload instanceof PreloadController) {
            this.preload = preload.enabled;
            this.preloadController = preload;
            this.preloadController.addEventListener('update', this.onPreloadChange.bind(this));
        }
    }

    private async fetchThrough(input: string | URL | globalThis.Request, init?: RequestInit) {
        const fetchSpan = await this.parentSpan?.startChildSpan({
            op: 'http.client',
            name: `GET ${input}`,
            attributes: { cacheKey: this.cacheKey, cache: 'miss' },
        });

        if (!this.cacheKey) {
            const resp = await fetch(input, init);

            fetchSpan?.setStatus({
                code: resp.ok ? SpanStatus.SPAN_STATUS_OK : SpanStatus.SPAN_STATUS_ERROR,
            });
            fetchSpan?.end();

            return resp;
        }

        const cache = await self.caches?.open(this.cacheKey!);
        const cacheMatch = await cache?.match(input);

        if (typeof cacheMatch !== 'undefined') {
            fetchSpan?.setAttribute('cache', 'hit');
            fetchSpan?.end();

            return cacheMatch;
        }

        const response = await fetch(input, init);

        if (response.ok) {
            cache?.put(input, response.clone());
        } else {
            fetchSpan?.setStatus({ code: SpanStatus.SPAN_STATUS_ERROR });
        }

        fetchSpan?.end();

        return response;
    }

    private onPreloadChange(preloadState: PreloadControllerState) {
        if (this.preload !== preloadState.enabled) {
            this.preload = preloadState.enabled;

            if (this.preload) {
                if (this.enabled && !this.complete) {
                    this.reset();
                    this.loadVideo();
                }
            } else {
                this.abortController.abort('disable');
            }
        }
    }

    private async loadVideo() {
        const version = ++this.version;
        const isStale = () => version !== this.version || this.abortController.signal.aborted;

        this.preloadController?.start();
        this.parentSpan = await this.startSpan({
            op: 'ui.task',
            name: `scrollmation ${this.videoSrc}`,
            attributes: { key: this.id, src: this.videoSrc, context: 'worker' },
            forceTransaction: true,
        });

        // eslint-disable-next-line prefer-const
        let demuxSpan: ExtendedSpan;
        let decodeSpan: ExtendedSpan;

        if (this.complete) {
            this.parentSpan?.end();
            return this.preloadController?.complete();
        }

        let frameIdx = 0;
        let fileSink: MP4FileSink = null!;

        const mp4boxfile = MP4Box.createFile(true);
        const decoder = new VideoDecoder({
            error: (err) => {
                this.log('error', `Encountered error:`, err);

                this.parentSpan?.setStatus({ code: SpanStatus.SPAN_STATUS_ERROR, message: err.message });
                this.preloadController?.stop();
            },
            output: (frameData) => {
                this.log('info', `Received frame: ${frameIdx} - Queue size: ${decoder.decodeQueueSize}`);

                this.frames[frameIdx] = frameData.clone();

                frameData.close();

                if (this.lastProgress) {
                    const frame = Math.floor((this.frames.length - 1) * this.lastProgress);

                    if (frameIdx === frame) {
                        this.progress(this.lastProgress);
                    }
                } else if (frameIdx === 0) {
                    this.progress(0);
                }

                if (frameIdx === this.frames.length - 1) {
                    // If we got stale, don't finalize
                    if (isStale()) {
                        return;
                    }

                    try {
                        decoder.close();
                    } catch (e) {
                        this.log('error', 'Decoder already closed', e);
                    }

                    decodeSpan?.end();

                    this.complete = true;
                    this.parentSpan?.end();
                    this.preloadController?.complete();

                    this.log('info', 'Updating completion');
                }

                frameIdx++;
            },
        });

        mp4boxfile.onSamples = async (track_id, ref, samples) => {
            if (isStale()) {
                return;
            }

            if (!decodeSpan) {
                decodeSpan = await this.parentSpan!.startChildSpan({
                    op: 'ui.task',
                    name: 'video-decode',
                });
            }

            this.log('info', `Received samples: ${samples.length}`);

            for (let i = 0; i < samples.length; i += 1) {
                const sample = samples[i];
                const type = sample.is_sync ? 'key' : 'delta';

                const chunk = new EncodedVideoChunk({
                    type,
                    timestamp: (1e6 * sample.cts) / sample.timescale,
                    duration: (1e6 * sample.duration) / sample.timescale,
                    data: sample.data,
                });

                this.log(
                    'info',
                    `Decoding chunk - Sample: ${i + 1} - Type: ${type} - Timestamp: ${sample.cts} - Duration: ${sample.duration}`,
                );

                try {
                    decoder.decode(chunk);
                } catch (e) {
                    // Decoder already closed
                    this.log('error', 'Decoder already closed', e);
                    return;
                }
            }

            try {
                await decoder.flush();
            } catch (e) {
                // Decoder already closed
                this.log('error', 'Decoder already closed', e);
                return;
            }

            demuxSpan?.end();
        };

        mp4boxfile.onReady = (info) => {
            if (isStale()) {
                return;
            }

            if (info && info.videoTracks && info.videoTracks[0]) {
                const [track] = info.videoTracks;

                this.log(
                    'info',
                    `Using track: ${track.codec} - ${track.video.width}x${track.video.height} - ${this.videoSrc}`,
                );

                this.frames = new Array(track.nb_samples);

                const decoderConfig: VideoDecoderConfig = {
                    codec: track.codec.startsWith('vp08') ? 'vp8' : track.codec,
                    codedWidth: track.video.width,
                    codedHeight: track.video.height,
                    optimizeForLatency: false,
                    hardwareAcceleration: 'prefer-software',
                };

                try {
                    decoder.configure({
                        ...decoderConfig,
                        description: getDescription(mp4boxfile, track),
                    });
                } catch (e) {
                    // Decoder was closed by reset/abort
                    this.log('error', 'Decoder was closed by reset/abort', e);
                    return;
                }

                demuxSpan.setAttributes(decoderConfig as unknown as { [key: string]: string | boolean });

                mp4boxfile.setExtractionOptions(track.id);
                mp4boxfile.start();
            } else {
                demuxSpan.setStatus({ code: SpanStatus.SPAN_STATUS_ERROR, message: 'Missing video track' });
                demuxSpan.end();
            }
        };

        mp4boxfile.onError = (error) => {
            this.log('error', `Received demux error: ${error}`);
        };

        this.abortController.signal.onabort = () => {
            mp4boxfile.onSamples = undefined;
            mp4boxfile.onReady = undefined;
            mp4boxfile.stop();

            try {
                decoder.close();
            } catch (e) {
                this.log('error', 'Decoder already closed', e);
            }

            this.parentSpan?.end();
        };

        const resp = await this.fetchThrough(this.videoSrc, {
            signal: this.abortController.signal,
            headers: {
                'accept-encoding': 'identity;q=0',
            },
        });

        if (!resp.ok) {
            this.parentSpan?.setStatus({ code: SpanStatus.SPAN_STATUS_ERROR });
            this.preloadController?.stop();
            return;
        }

        demuxSpan = await this.parentSpan.startChildSpan({
            op: 'ui.task',
            name: 'video-demux',
        });

        fileSink = new MP4FileSink(mp4boxfile, () => {
            decoder?.flush();
        });

        resp.body?.pipeTo(new WritableStream(fileSink, { highWaterMark: 2 }));
    }

    private reset() {
        this.version++;
        this.abortController.abort('reset');
        this.abortController = new AbortController();
    }

    enable() {
        if (!this.enabled) {
            this.enabled = true;

            if (this.preload && !this.complete) {
                this.reset();
                this.loadVideo();
            }
        }
    }

    progress(progress: number) {
        this.lastProgress = progress;

        if (!this.canvasCtx) {
            return;
        }

        const frameIdx = Math.floor((this.frames.length - 1) * progress);
        const frame = this.frames[frameIdx];

        if (frame) {
            requestAnimationFrame(() => {
                if (
                    this.canvasCtx!.canvas.width !== frame.displayWidth ||
                    this.canvasCtx!.canvas.height !== frame.displayHeight
                ) {
                    this.canvasCtx!.canvas.width = frame.displayWidth;
                    this.canvasCtx!.canvas.height = frame.displayHeight;
                }

                this.canvasCtx!.clearRect(0, 0, this.canvasCtx!.canvas.width, this.canvasCtx!.canvas.height);
                this.canvasCtx!.drawImage(
                    frame,
                    0,
                    0,
                    this.canvasCtx!.canvas.width,
                    this.canvasCtx!.canvas.height,
                );
            });
        }
    }

    updateSrc(src: string) {
        if (src !== this.videoSrc) {
            this.videoSrc = src;
            this.complete = false;
            this.disposeFrames();

            if (this.preload && this.enabled) {
                this.reset();
                this.loadVideo();
            }
        }
    }

    disable() {
        if (this.enabled) {
            this.enabled = false;
            this.version++;
            this.abortController.abort('disable');
        }
    }

    private disposeFrames() {
        this.frames = [];
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private log(level: 'info' | 'error', ...parts: any[]) {
        if (!this.quiet) {
            console[level](`[${this.id}]`, ...parts);
        }
    }
}

expose(RemoteScrollmation);
