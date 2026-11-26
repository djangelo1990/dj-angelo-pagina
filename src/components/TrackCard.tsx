import React, { useEffect, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Lock,
  Pause,
  Play,
  RotateCcw,
  RotateCw,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type { CatalogTrack, VisitorTrackStatus } from '../types/catalog';
import { formatDuration, formatTrackNumber } from '../lib/format';
import fallbackCoverImg from '../assets/images/fallback_vinyl_cover_1795526805057.jpg';

interface TrackCardProps {
  track: CatalogTrack;
  globalCoverUrl?: string;
  visitorStatus?: VisitorTrackStatus;
  audioReady: boolean;
  isCurrentTrack: boolean;
  isPlaying: boolean;
  isLoading: boolean;
  currentTime: number;
  duration: number;
  volume: number;
  errorMessage: string | null;
  onRequestPlay: (track: CatalogTrack) => void;
  onTogglePlayPause: () => void;
  onSeek: (seconds: number) => void;
  onVolumeChange: (volume: number) => void;
}

export const TrackCard: React.FC<TrackCardProps> = ({
  track,
  globalCoverUrl,
  visitorStatus,
  audioReady,
  isCurrentTrack,
  isPlaying,
  isLoading,
  currentTime,
  duration,
  volume,
  errorMessage,
  onRequestPlay,
  onTogglePlayPause,
  onSeek,
  onVolumeChange,
}) => {
  const [imgError, setImgError] = useState(false);

  const chosenCover = globalCoverUrl || track.coverUrl;

  useEffect(() => {
    setImgError(false);
  }, [chosenCover]);

  const isConsumed = visitorStatus?.status === 'completed';
  const isInProgress = visitorStatus?.status === 'in_progress';
  const displayDuration = isCurrentTrack && duration > 0 ? duration : track.durationSeconds;
  const displayCurrent = isCurrentTrack
    ? currentTime
    : isInProgress
      ? visitorStatus.resumePositionSeconds
      : 0;
  const progressPercent =
    displayDuration > 0 ? Math.min(100, Math.max(0, (displayCurrent / displayDuration) * 100)) : 0;

  const coverSrc = !imgError && chosenCover ? chosenCover : fallbackCoverImg;

  return (
    <article
      id={`track-${track.id}`}
      onContextMenu={(e) => e.preventDefault()}
      className={`group flex flex-col justify-between bg-[#111116] border rounded-xl p-5 gap-4 transition-all duration-200 ${
        isCurrentTrack
          ? 'border-[#E11D2E]/80 led-red-glow bg-[#14141B]'
          : isConsumed
            ? 'border-white/[0.06] opacity-90'
            : 'border-white/[0.08] hover:border-white/20 hover:-translate-y-0.5'
      }`}
    >
      {/* Header: Compact 56x56 Cover + Clean Metadata + Title */}
      <div className="flex items-start gap-3.5">
        <div className="relative w-14 h-14 rounded-lg bg-[#08080A] overflow-hidden shrink-0 border border-white/10">
          <img
            src={coverSrc}
            alt={`Portada de ${track.title}`}
            referrerPolicy="no-referrer"
            loading="lazy"
            onError={() => setImgError(true)}
            className={`w-full h-full object-cover transition-transform duration-200 ${
              isConsumed ? 'grayscale-[45%] brightness-75' : 'group-hover:scale-105'
            }`}
          />
          {isCurrentTrack && (
            <div
              aria-hidden="true"
              className="absolute bottom-0 inset-x-0 h-[2px] bg-[#E11D2E] led-red-line"
            />
          )}
        </div>

        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex items-center justify-between gap-2 text-xs text-zinc-400 font-mono-tabular">
            <span className="truncate">
              Pista {formatTrackNumber(track.trackNumber)}
            </span>
            <span className="shrink-0">
              {displayDuration > 0 ? formatDuration(displayDuration) : 'MP3'}
            </span>
          </div>

          <h3 className="text-[15px] font-semibold text-white leading-snug line-clamp-2 min-h-[2.5rem]">
            {track.title}
          </h3>

          <div className="flex items-center gap-1.5 text-xs pt-0.5">
            {isConsumed ? (
              <>
                <Lock className="w-3.5 h-3.5 text-[#E11D2E] shrink-0" aria-hidden="true" />
                <span className="text-zinc-300 font-medium truncate">Escucha única utilizada</span>
              </>
            ) : !audioReady ? (
              <>
                <AlertCircle className="w-3.5 h-3.5 text-amber-400 shrink-0" aria-hidden="true" />
                <span className="text-amber-300 font-medium truncate">Audio pendiente de carga</span>
              </>
            ) : isCurrentTrack && isPlaying ? (
              <>
                <CheckCircle2 className="w-3.5 h-3.5 text-[#E11D2E] shrink-0" aria-hidden="true" />
                <span className="text-white font-medium truncate">Reproduciendo ahora</span>
              </>
            ) : isInProgress ? (
              <>
                <CheckCircle2 className="w-3.5 h-3.5 text-zinc-200 shrink-0" aria-hidden="true" />
                <span className="text-zinc-300 font-medium truncate">
                  En curso · Desde {formatDuration(visitorStatus.resumePositionSeconds)}
                </span>
              </>
            ) : (
              <>
                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" aria-hidden="true" />
                <span className="text-zinc-300 font-medium truncate">Disponible · 1 escucha</span>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Studio Audio Deck Controls */}
      <div className="pt-3.5 border-t border-white/[0.08]">
        {isConsumed ? (
          <div
            role="status"
            className="py-2.5 px-3 rounded-lg bg-[#08080A] border border-[#E11D2E]/30 text-xs text-zinc-200 leading-relaxed flex items-center gap-2.5"
          >
            <Lock className="w-4 h-4 text-[#E11D2E] shrink-0" aria-hidden="true" />
            <span>Ya utilizaste tu escucha completa de este enganchado</span>
          </div>
        ) : isCurrentTrack ? (
          <div className="space-y-3">
            {/* Scrubber & Time Readout */}
            <div className="space-y-1.5">
              <input
                type="range"
                aria-label={`Progreso de ${track.title}`}
                min={0}
                max={Math.max(displayDuration, 1)}
                step={0.5}
                value={Math.min(displayCurrent, Math.max(displayDuration, 1))}
                onChange={(e) => onSeek(Number(e.target.value))}
                style={{
                  background: `linear-gradient(to right, #E11D2E ${progressPercent}%, rgba(255,255,255,0.14) ${progressPercent}%)`,
                }}
                className="studio-range w-full h-1.5 rounded-full"
              />
              <div className="flex items-center justify-between text-[11px] text-zinc-400 font-mono-tabular">
                <span className="text-white">{formatDuration(displayCurrent)}</span>
                <span>{formatDuration(displayDuration)}</span>
              </div>
            </div>

            {/* Transport & Volume */}
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => onSeek(Math.max(0, displayCurrent - 15))}
                  aria-label="Retroceder 15 segundos"
                  title="Retroceder 15s"
                  className="h-10 px-2.5 rounded-lg bg-[#1A1A22] hover:bg-white/10 text-zinc-200 flex items-center gap-1 text-xs font-mono-tabular transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E11D2E]"
                >
                  <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                  <span>15</span>
                </button>

                <button
                  type="button"
                  onClick={onTogglePlayPause}
                  disabled={isLoading}
                  aria-label={isPlaying ? 'Pausar reproducción' : 'Continuar reproducción'}
                  className="h-10 w-11 rounded-lg bg-[#E11D2E] hover:bg-[#C81625] disabled:opacity-60 text-white flex items-center justify-center transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
                >
                  {isPlaying ? (
                    <Pause className="w-4 h-4 fill-current" aria-hidden="true" />
                  ) : (
                    <Play className="w-4 h-4 fill-current ml-0.5" aria-hidden="true" />
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => onSeek(Math.min(displayDuration, displayCurrent + 15))}
                  aria-label="Adelantar 15 segundos"
                  title="Adelantar 15s"
                  className="h-10 px-2.5 rounded-lg bg-[#1A1A22] hover:bg-white/10 text-zinc-200 flex items-center gap-1 text-xs font-mono-tabular transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E11D2E]"
                >
                  <span>15</span>
                  <RotateCw className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => onVolumeChange(volume > 0 ? 0 : 1)}
                  aria-label={volume > 0 ? 'Silenciar' : 'Activar sonido'}
                  className="h-9 w-9 rounded-lg text-zinc-400 hover:text-white hover:bg-white/5 flex items-center justify-center transition-colors"
                >
                  {volume > 0 ? (
                    <Volume2 className="w-4 h-4" aria-hidden="true" />
                  ) : (
                    <VolumeX className="w-4 h-4 text-[#E11D2E]" aria-hidden="true" />
                  )}
                </button>
                <input
                  type="range"
                  aria-label="Volumen"
                  min={0}
                  max={1}
                  step={0.05}
                  value={volume}
                  onChange={(e) => onVolumeChange(Number(e.target.value))}
                  style={{
                    background: `linear-gradient(to right, #FAFAFA ${volume * 100}%, rgba(255,255,255,0.16) ${volume * 100}%)`,
                  }}
                  className="studio-range w-14 h-1 rounded-full hidden sm:block"
                />
              </div>
            </div>

            {errorMessage && (
              <p className="text-xs text-[#FCA5A5] leading-snug">{errorMessage}</p>
            )}
          </div>
        ) : (
          <div className="space-y-2">
            {/* Idle scrubber preview bar if track was previously paused mid-way */}
            {isInProgress && displayDuration > 0 && (
              <div className="space-y-1">
                <div className="w-full h-1 rounded-full bg-white/10 overflow-hidden">
                  <div
                    className="h-full bg-[#E11D2E]/80"
                    style={{ width: `${progressPercent}%` }}
                  />
                </div>
              </div>
            )}

            <button
              type="button"
              disabled={!audioReady || isLoading}
              onClick={() => onRequestPlay(track)}
              className="w-full min-h-[46px] px-4 py-2.5 rounded-lg bg-white text-[#08080A] hover:bg-[#E11D2E] hover:text-white disabled:bg-white/10 disabled:text-zinc-500 disabled:cursor-not-allowed font-bold text-sm flex items-center justify-center gap-2 transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E11D2E]"
            >
              <Play className="w-4 h-4 fill-current" aria-hidden="true" />
              <span>
                {isLoading
                  ? 'Cargando audio...'
                  : !audioReady
                    ? 'Audio en espera'
                    : isInProgress
                      ? 'Reanudar enganchado'
                      : 'Escuchar enganchado'}
              </span>
            </button>
            {errorMessage && (
              <p className="text-xs text-[#FCA5A5] leading-snug">{errorMessage}</p>
            )}
          </div>
        )}
      </div>
    </article>
  );
};
