import { useId, useMemo, useSyncExternalStore, type CSSProperties } from 'react';
import {
  getBotAvatarPrefsServerSnapshot,
  getBotAvatarPrefsSnapshot,
  resolveBotAvatarSpec,
  subscribeBotAvatarPrefs,
  type BotAvatarOverride,
  type BotAvatarPhase,
  type BotAvatarShape,
  type ResolvedBotAvatarSpec,
} from '../utils/botAvatar';

export interface BotAvatarProps {
  botId?: string | null;
  name?: string | null;
  shape?: BotAvatarShape;
  seed?: string;
  size?: number;
  phase?: BotAvatarPhase;
  audioLevel?: number;
  showStatusDot?: boolean;
  framed?: boolean;
  className?: string;
  title?: string;
}

const WAVEFORM_TICKS = 12;

function phaseDotColor(phase: BotAvatarPhase): string {
  switch (phase) {
    case 'recording':
      return 'var(--status-danger-dot)';
    case 'listening':
      return 'var(--status-live-dot)';
    case 'speaking':
      return 'var(--text-primary)';
    case 'thinking':
      return 'var(--status-warn-dot)';
    case 'error':
      return 'var(--status-danger-dot)';
    default:
      return 'var(--text-muted)';
  }
}

function resolveEnergy(phase: BotAvatarPhase, audioLevel?: number): number {
  if (typeof audioLevel === 'number' && Number.isFinite(audioLevel)) {
    return Math.max(0, Math.min(1, audioLevel));
  }
  switch (phase) {
    case 'speaking':
      return 0.48;
    case 'listening':
      return 0.22;
    case 'recording':
      return 0.18;
    case 'thinking':
      return 0.28;
    default:
      return 0;
  }
}

function renderPhaseAura(phase: BotAvatarPhase, energy: number, size: number, hash: number) {
  if (phase === 'idle' || phase === 'error') return null;
  const detailed = size >= 22;

  if (phase === 'recording') {
    return (
      <g className="bot-avatar-aura-layer" aria-hidden="true">
        <circle
          cx={20}
          cy={20}
          r={18.2}
          fill="none"
          stroke="var(--status-danger-dot)"
          strokeWidth={1.1}
          strokeOpacity={0.42}
          className="bot-avatar-recording-ring"
        />
        {detailed && (
          <circle
            cx={20}
            cy={20}
            r={16.6}
            fill="none"
            stroke="currentColor"
            strokeWidth={0.75}
            strokeOpacity={0.2}
          />
        )}
      </g>
    );
  }

  if (phase === 'thinking') {
    return (
      <g className="bot-avatar-aura-layer" aria-hidden="true">
        <circle
          cx={20}
          cy={20}
          r={18.2}
          fill="none"
          stroke="currentColor"
          strokeWidth={1.0}
          strokeOpacity={0.14}
        />
        <circle
          cx={20}
          cy={20}
          r={18.2}
          fill="none"
          stroke="currentColor"
          strokeWidth={1.55}
          strokeOpacity={0.82}
          strokeDasharray="22 92"
          strokeLinecap="round"
          className="bot-avatar-thinking-orbit"
        />
      </g>
    );
  }

  if (phase === 'listening') {
    return (
      <g className="bot-avatar-aura-layer" aria-hidden="true">
        <circle
          cx={20}
          cy={20}
          r={18.1}
          fill="none"
          stroke="currentColor"
          strokeWidth={1.05}
          strokeOpacity={0.22 + energy * 0.34}
          className="bot-avatar-aura-ring"
        />
      </g>
    );
  }

  // Speaking: Pipecat CircularWaveform & LiveKit Aura inspired monochrome energy halo
  const baseR = 16.8;
  return (
    <g className="bot-avatar-aura-layer" aria-hidden="true">
      <circle
        cx={20}
        cy={20}
        r={18.2}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.25}
        strokeOpacity={0.28 + energy * 0.56}
        className="bot-avatar-aura-ring"
      />
      {detailed && (
        <g className="bot-avatar-energy-wave">
          {Array.from({ length: WAVEFORM_TICKS }, (_, idx) => {
            const angle = (idx * Math.PI * 2) / WAVEFORM_TICKS - Math.PI / 2;
            const harmonic = 0.55 + 0.45 * Math.abs(Math.sin(idx * 1.7 + (hash % 7)));
            const len = 1.2 + energy * 3.1 * harmonic;
            const x1 = Number((20 + Math.cos(angle) * baseR).toFixed(2));
            const y1 = Number((20 + Math.sin(angle) * baseR).toFixed(2));
            const x2 = Number((20 + Math.cos(angle) * (baseR + len)).toFixed(2));
            const y2 = Number((20 + Math.sin(angle) * (baseR + len)).toFixed(2));
            return (
              <line
                key={idx}
                x1={x1}
                y1={y1}
                x2={x2}
                y2={y2}
                stroke="currentColor"
                strokeWidth={1.2}
                strokeLinecap="round"
                strokeOpacity={0.34 + energy * 0.54}
              />
            );
          })}
        </g>
      )}
    </g>
  );
}

function renderArchetypeSvg(spec: ResolvedBotAvatarSpec, gradId: string) {
  const { shape, rotationDeg, density, strokeWidth, asymmetry, hash } = spec;

  switch (shape) {
    case 'orb': {
      const cxOffset = (asymmetry - 1.5) * 1.6;
      const cyOffset = (((hash >>> 16) % 3) - 1) * 1.4;
      const dash = density % 2 === 0 ? '3 3' : '4 2.5';
      return (
        <>
          <defs>
            <radialGradient id={gradId} cx="34%" cy="32%" r="70%">
              <stop offset="0%" stopColor="currentColor" stopOpacity="0.96" />
              <stop offset="65%" stopColor="currentColor" stopOpacity="0.42" />
              <stop offset="100%" stopColor="currentColor" stopOpacity="0.16" />
            </radialGradient>
          </defs>
          <circle
            cx={20}
            cy={20}
            r={16.5}
            fill="none"
            stroke="currentColor"
            strokeOpacity={0.24}
            strokeWidth={1.15}
            strokeDasharray={dash}
            className="bot-avatar-orbit"
          />
          <circle
            cx={20 + cxOffset * 0.35}
            cy={20 + cyOffset * 0.35}
            r={11.8}
            fill={`url(#${gradId})`}
            className="bot-avatar-core"
          />
          <circle
            cx={16.5 + cxOffset * 0.45}
            cy={16.2 + cyOffset * 0.45}
            r={3.2}
            fill="currentColor"
            fillOpacity={0.85}
          />
        </>
      );
    }

    case 'wave-ring': {
      const rings = Math.min(4, Math.max(2, density - 2));
      const radii = rings === 2 ? [15.5, 9.5] : rings === 3 ? [16, 11.2, 6.8] : [16.5, 12.6, 8.8, 5.4];
      return (
        <>
          {radii.map((r, idx) => (
            <circle
              key={r}
              cx={20}
              cy={20}
              r={r}
              fill="none"
              stroke="currentColor"
              strokeWidth={idx === 0 ? 1.2 : strokeWidth}
              strokeOpacity={0.22 + (idx / Math.max(1, radii.length)) * 0.52}
              className={idx === 0 ? 'bot-avatar-wave-outer' : 'bot-avatar-wave-inner'}
            />
          ))}
          <circle cx={20} cy={20} r={3.8} fill="currentColor" className="bot-avatar-core" />
        </>
      );
    }

    case 'prism': {
      const sides = asymmetry % 2 === 0 ? 3 : 4;
      const outerPts: string[] = [];
      const innerPts: string[] = [];
      const baseAngle = -Math.PI / 2 + ((rotationDeg % 90) * Math.PI) / 180;
      for (let i = 0; i < sides; i++) {
        const a = baseAngle + (i * Math.PI * 2) / sides;
        outerPts.push(`${(20 + Math.cos(a) * 14.5).toFixed(1)},${(20 + Math.sin(a) * 14.5).toFixed(1)}`);
        innerPts.push(`${(20 + Math.cos(a) * 7.2).toFixed(1)},${(20 + Math.sin(a) * 7.2).toFixed(1)}`);
      }
      return (
        <g className="bot-avatar-prism">
          <polygon
            points={outerPts.join(' ')}
            fill="none"
            stroke="currentColor"
            strokeWidth={strokeWidth}
            strokeLinejoin="round"
          />
          <polygon
            points={innerPts.join(' ')}
            fill="currentColor"
            fillOpacity={0.2}
            stroke="currentColor"
            strokeOpacity={0.55}
            strokeWidth={1.1}
            strokeLinejoin="round"
          />
          <circle cx={20} cy={20} r={2.2} fill="currentColor" />
        </g>
      );
    }

    case 'constellation': {
      const nodeCount = Math.min(5, Math.max(3, density - 1));
      const nodes: Array<{ x: number; y: number; r: number }> = [];
      for (let i = 0; i < nodeCount; i++) {
        const angle = ((rotationDeg + i * (360 / nodeCount) + ((hash >>> (i * 3)) % 24) - 12) * Math.PI) / 180;
        const dist = i === 0 ? 11.5 : 8.5 + (((hash >>> (i * 4 + 2)) % 5) * 1.4);
        nodes.push({
          x: Number((20 + Math.cos(angle) * dist).toFixed(1)),
          y: Number((20 + Math.sin(angle) * dist).toFixed(1)),
          r: i % 2 === 0 ? 2.7 : 2.1,
        });
      }
      return (
        <g className="bot-avatar-graph">
          {nodes.map((node, idx) => {
            const next = nodes[(idx + 1) % nodes.length];
            return (
              <line
                key={`e-${idx}`}
                x1={node.x}
                y1={node.y}
                x2={next.x}
                y2={next.y}
                stroke="currentColor"
                strokeOpacity={0.34}
                strokeWidth={1.2}
              />
            );
          })}
          {nodes.length >= 4 && (
            <line
              x1={nodes[0].x}
              y1={nodes[0].y}
              x2={nodes[2].x}
              y2={nodes[2].y}
              stroke="currentColor"
              strokeOpacity={0.22}
              strokeWidth={1.05}
            />
          )}
          {nodes.map((node, idx) => (
            <circle
              key={`n-${idx}`}
              cx={node.x}
              cy={node.y}
              r={node.r}
              fill="currentColor"
              fillOpacity={idx === 0 ? 1 : 0.82}
            />
          ))}
        </g>
      );
    }

    case 'pulse-grid': {
      const barCount = 4;
      const heights = [
        10 + ((hash >>> 2) % 8),
        18 + ((hash >>> 5) % 8),
        14 + ((hash >>> 9) % 10),
        9 + ((hash >>> 13) % 8),
      ];
      const barWidth = 3.4;
      const gap = 2.6;
      const totalW = barCount * barWidth + (barCount - 1) * gap;
      const startX = (40 - totalW) / 2;
      return (
        <g className="bot-avatar-bars">
          {heights.map((h, idx) => (
            <rect
              key={idx}
              x={Number((startX + idx * (barWidth + gap)).toFixed(1))}
              y={Number((20 - h / 2).toFixed(1))}
              width={barWidth}
              height={h}
              rx={1.7}
              fill="currentColor"
              fillOpacity={idx === 1 || idx === 2 ? 0.96 : 0.48}
              className={`bot-avatar-bar bot-avatar-bar-${idx}`}
            />
          ))}
        </g>
      );
    }

    case 'halo': {
      const tilt = 22 + asymmetry * 7;
      const accentAngle = ((rotationDeg + 45) * Math.PI) / 180;
      const satX = Number((20 + Math.cos(accentAngle) * 13.5).toFixed(1));
      const satY = Number((20 + Math.sin(accentAngle) * 6.5).toFixed(1));
      return (
        <g className="bot-avatar-halo">
          <ellipse
            cx={20}
            cy={20}
            rx={15}
            ry={6.8}
            transform={`rotate(${-tilt} 20 20)`}
            fill="none"
            stroke="currentColor"
            strokeWidth={strokeWidth}
            strokeOpacity={0.9}
          />
          <ellipse
            cx={20}
            cy={20}
            rx={15}
            ry={6.8}
            transform={`rotate(${tilt} 20 20)`}
            fill="none"
            stroke="currentColor"
            strokeWidth={1.3}
            strokeOpacity={0.34}
          />
          <circle cx={20} cy={20} r={3.1} fill="currentColor" className="bot-avatar-core" />
          <circle cx={satX} cy={satY} r={1.8} fill="currentColor" fillOpacity={0.75} />
        </g>
      );
    }
  }
}

export function BotAvatar({
  botId,
  name,
  shape,
  seed,
  size = 36,
  phase = 'idle',
  audioLevel,
  showStatusDot = false,
  framed = false,
  className = '',
  title,
}: BotAvatarProps) {
  const gradId = useId();
  const prefsSnapshot = useSyncExternalStore(
    subscribeBotAvatarPrefs,
    getBotAvatarPrefsSnapshot,
    getBotAvatarPrefsServerSnapshot,
  );

  const explicitOverride: BotAvatarOverride | null = useMemo(() => {
    if (!shape && !seed) return null;
    return { shape, seed };
  }, [shape, seed]);

  const spec = useMemo(
    () => resolveBotAvatarSpec(botId, name, explicitOverride, prefsSnapshot),
    [botId, name, explicitOverride, prefsSnapshot],
  );

  const energy = resolveEnergy(phase, audioLevel);
  const svgSize = framed ? Math.round(size * 0.68) : size;
  const dotSize = Math.max(7, Math.round(size * 0.22));

  const rootStyle = {
    width: size,
    height: size,
    color: 'var(--text-primary)',
    '--bot-energy': energy.toFixed(3),
  } as CSSProperties;

  return (
    <span
      className={`bot-avatar bot-avatar-phase-${phase} ${framed ? 'bot-avatar-framed' : ''} ${className}`.trim()}
      style={rootStyle}
      title={title}
      role={title ? 'img' : undefined}
      aria-label={title || undefined}
      aria-hidden={title ? undefined : true}
    >
      <svg
        width={svgSize}
        height={svgSize}
        viewBox="0 0 40 40"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        className="bot-avatar-svg"
        aria-hidden="true"
      >
        {renderPhaseAura(phase, energy, size, spec.hash)}
        {renderArchetypeSvg(spec, gradId)}
      </svg>
      {showStatusDot && (
        <span
          className="bot-avatar-dot"
          aria-hidden="true"
          style={{
            width: dotSize,
            height: dotSize,
            backgroundColor: phaseDotColor(phase),
          }}
        />
      )}
    </span>
  );
}
