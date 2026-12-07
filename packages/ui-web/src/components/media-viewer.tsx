import { ChevronLeft, ChevronRight, Pause, Play } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { cn } from '../lib/cn';
import { Button } from './button';
import { Notice } from './notice';

/** Arrow keys skip the voice note by this many seconds. */
const SKIP_SECONDS = 5;

const clock = (seconds: number) => {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
};

export interface MediaPhoto {
  id: string;
  /** A short-lived presigned URL from the API (at most 5 minutes). Never stored or cached. */
  src: string;
  /** From the API: "Photo 2 of 6 of Amaka". */
  alt: string;
}

export interface MediaViewerProps {
  photos: MediaPhoto[];
  /** Burned over evidence media: the admin's display name and the time. */
  watermark?: string;
  labels: {
    /** Accessible name of the viewer ("Photos of Zara"). */
    region: string;
    previous: string;
    next: string;
    /** "1 of 4" for the current position. */
    position: (current: number, total: number) => string;
    /** Shown when the link has expired or the file fails to load. */
    loadFailedTitle: string;
    loadFailedBody: string;
    /** "Get a new link" */
    reload: string;
  };
  /** Asks the API for fresh presigned URLs. */
  onReload?: () => void;
  className?: string;
}

/**
 * Member photos for review. Photos stay full colour and are never filtered. Left and right
 * arrow keys move between photos when the viewer has focus; the buttons do the same.
 */
export const MediaViewer = ({
  photos,
  watermark,
  labels,
  onReload,
  className,
}: MediaViewerProps) => {
  const [index, setIndex] = useState(0);
  const [failed, setFailed] = useState(false);
  const current = photos[Math.min(index, photos.length - 1)];
  const go = (step: number) => {
    setFailed(false);
    setIndex((value) => Math.min(photos.length - 1, Math.max(0, value + step)));
  };

  if (!current) return null;
  return (
    <div
      role="group"
      aria-label={labels.region}
      tabIndex={0}
      onKeyDown={(event) => {
        if (event.key === 'ArrowLeft') go(-1);
        if (event.key === 'ArrowRight') go(1);
      }}
      className={cn('flex flex-col gap-2', className)}
    >
      {failed ? (
        <Notice
          tone="error"
          title={labels.loadFailedTitle}
          action={
            onReload ? (
              <Button variant="secondary" size="compact" onClick={onReload}>
                {labels.reload}
              </Button>
            ) : undefined
          }
        >
          {labels.loadFailedBody}
        </Notice>
      ) : (
        <div className="relative aspect-[4/5] overflow-hidden rounded-sm bg-sunken">
          <img
            src={current.src}
            alt={current.alt}
            onError={() => setFailed(true)}
            className="size-full object-cover"
            // Evidence must not be dragged out of the console or kept by the browser.
            draggable={false}
            referrerPolicy="no-referrer"
          />
          {watermark ? (
            <p
              aria-hidden
              className="pointer-events-none absolute inset-0 flex -rotate-12 items-center justify-center text-center text-caption font-bold text-inverse-fg opacity-60 mix-blend-difference"
            >
              {watermark}
            </p>
          ) : null}
        </div>
      )}
      <div className="flex items-center gap-2">
        <Button
          variant="secondary"
          size="compact"
          onClick={() => go(-1)}
          aria-disabled={index === 0 || undefined}
          disabled={index === 0}
        >
          <ChevronLeft aria-hidden focusable={false} className="size-4" />
          {labels.previous}
        </Button>
        <p aria-live="polite" className="flex-1 text-center text-body-sm font-bold tabular-nums">
          {labels.position(index + 1, photos.length)}
        </p>
        <Button
          variant="secondary"
          size="compact"
          onClick={() => go(1)}
          disabled={index >= photos.length - 1}
        >
          {labels.next}
          <ChevronRight aria-hidden focusable={false} className="size-4" />
        </Button>
      </div>
    </div>
  );
};

export interface VoiceNoteProps {
  /** A short-lived presigned URL from the API. */
  src: string;
  /** Length in seconds from the API, shown before the file has loaded. */
  durationSeconds?: number;
  /** The transcript, when the API has one. */
  transcript?: ReactNode;
  labels: {
    /** Accessible name of the player ("Voice note from Zara, intro"). */
    region: string;
    play: string;
    pause: string;
    /** Accessible name of the scrubber ("Position"). */
    position: string;
    /** Heading above the transcript ("Transcript"). */
    transcript: string;
    /** "Space to play or pause. Left and right arrows skip 5 seconds." */
    keyboardHint: string;
    loadFailedTitle: string;
    loadFailedBody: string;
  };
  className?: string;
}

/**
 * A voice note with play and pause, a scrubber, the duration and the transcript. The
 * scrubber is a real range input, so arrow keys work on it without extra code; on the play
 * button, left and right skip five seconds.
 */
export const VoiceNote = ({
  src,
  durationSeconds,
  transcript,
  labels,
  className,
}: VoiceNoteProps) => {
  const audio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(durationSeconds ?? 0);
  const [failed, setFailed] = useState(false);

  // A new file starts from the beginning, stopped.
  const [loadedSrc, setLoadedSrc] = useState(src);
  if (src !== loadedSrc) {
    setLoadedSrc(src);
    setFailed(false);
    setPosition(0);
    setPlaying(false);
  }

  const toggle = () => {
    const element = audio.current;
    if (!element) return;
    if (element.paused) void element.play().catch(() => setFailed(true));
    else element.pause();
  };
  const seek = (seconds: number) => {
    const element = audio.current;
    if (!element) return;
    const next = Math.min(duration || 0, Math.max(0, seconds));
    element.currentTime = next;
    setPosition(next);
  };

  return (
    <div role="group" aria-label={labels.region} className={cn('flex flex-col gap-2', className)}>
      {/* Captions for a voice note are its transcript, shown below when the API has one. */}
      <audio
        ref={audio}
        src={src}
        preload="metadata"
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onTimeUpdate={(event) => setPosition(event.currentTarget.currentTime)}
        onLoadedMetadata={(event) => {
          if (Number.isFinite(event.currentTarget.duration))
            setDuration(event.currentTarget.duration);
        }}
        onError={() => setFailed(true)}
      />
      {failed ? (
        <Notice tone="error" title={labels.loadFailedTitle}>
          {labels.loadFailedBody}
        </Notice>
      ) : (
        <div className="flex items-center gap-3">
          <Button
            size="icon"
            aria-label={playing ? labels.pause : labels.play}
            onClick={toggle}
            onKeyDown={(event) => {
              if (event.key === 'ArrowLeft') seek(position - SKIP_SECONDS);
              if (event.key === 'ArrowRight') seek(position + SKIP_SECONDS);
            }}
          >
            {playing ? (
              <Pause aria-hidden focusable={false} className="size-5" />
            ) : (
              <Play aria-hidden focusable={false} className="size-5" />
            )}
          </Button>
          <div className="min-w-0 flex-1">
            <input
              type="range"
              aria-label={labels.position}
              aria-valuetext={`${clock(position)} / ${clock(duration)}`}
              min={0}
              max={duration || 0}
              step={1}
              value={Math.min(position, duration || 0)}
              onChange={(event) => seek(Number(event.target.value))}
              className="h-6 w-full cursor-pointer accent-fg"
            />
            <div className="flex justify-between font-code text-caption text-fg-2 tabular-nums">
              <span>{clock(position)}</span>
              <span>{clock(duration)}</span>
            </div>
          </div>
        </div>
      )}
      {transcript ? (
        <div>
          <h4 className="text-label text-fg-2 uppercase">{labels.transcript}</h4>
          <p className="mt-1 text-body-sm">{transcript}</p>
        </div>
      ) : null}
      <p className="text-body-sm text-fg-2">{labels.keyboardHint}</p>
    </div>
  );
};
