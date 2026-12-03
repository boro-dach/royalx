'use client';

import React, { useState, useEffect, useRef } from 'react';

const GAME_DURATIONS: Record<string, number> = {
  darts: 1600,
  dice: 2800,
  bowling: 2800,
  football: 2800,
  basketball: 2800,
  slots: 2800
};

type AnimPhase = 'idle' | 'waiting' | 'result_anim' | 'result_static';

interface TelegramDiceStickerProps {
  gameId: string;
  isRolling?: boolean;
  resultValue?: number | null;
  isWin?: boolean | null;
  size?: number;
  onAnimationComplete?: (() => void) | null;
}

/**
 * TelegramDiceSticker
 *
 * Seamless animation flow:
 * 1. idle             — static idle frame before roll
 * 2. waiting          — API request in-flight: subtle pulse
 * 3. result_anim      — immediately plays outcome-specific webp animation from frame 0
 * 4. result_static    — freezes on static end frame after duration, triggers onAnimationComplete
 */
export default function TelegramDiceSticker({
  gameId,
  isRolling = false,
  resultValue = null,
  isWin = null,
  size = 140,
  onAnimationComplete = null
}: TelegramDiceStickerProps) {
  // 'idle' | 'waiting' | 'result_anim' | 'result_static'
  const [animPhase, setAnimPhase] = useState<AnimPhase>('idle');
  const [animTimestamp, setAnimTimestamp] = useState<number>(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevResultRef = useRef<number | null>(null);

  useEffect(() => {
    if (timerRef.current) clearTimeout(timerRef.current);

    if (isRolling && resultValue === null) {
      setAnimPhase('waiting');
    } else if (resultValue !== null) {
      // Whenever resultValue changes or a fresh roll arrives
      setAnimTimestamp(Date.now());
      setAnimPhase('result_anim');

      const duration = GAME_DURATIONS[gameId] || 2800;
      timerRef.current = setTimeout(() => {
        setAnimPhase('result_static');
        if (onAnimationComplete) {
          onAnimationComplete();
        }
      }, duration);
    } else {
      setAnimPhase('idle');
    }

    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [isRolling, resultValue, gameId]);

  // Reset to idle on gameId switch
  useEffect(() => {
    if (!isRolling && resultValue === null) {
      setAnimPhase('idle');
    }
  }, [gameId]);

  // ─── Slot machine multi-layer composition ───
  if (gameId === 'slots') {
    // Telegram Slots (1..64): 0=BAR (+2), 1=Grape (+3), 2=Lemon (+4), 3=Seven (+0)
    const map = [2, 3, 4, 0];
    const val = resultValue || 1;
    const isJackpot = val === 64;

    let leftIdx: number, centerIdx: number, rightIdx: number;
    if (isJackpot) {
      leftIdx = 9;
      centerIdx = 15;
      rightIdx = 21;
    } else {
      leftIdx = 4 + map[(val - 1) & 3];
      centerIdx = 10 + map[((val - 1) >> 2) & 3];
      rightIdx = 16 + map[((val - 1) >> 4) & 3];
    }

    const isSpinning = animPhase === 'result_anim';
    const isWaiting = animPhase === 'waiting';
    const isStatic = animPhase === 'result_static' || animPhase === 'idle';

    const bgSrc = '/stickers/slots/slots_1_static.webp';

    const frameSrc = isSpinning
      ? `/stickers/slots/slots_2.webp?t=${animTimestamp}`
      : isWaiting
      ? '/stickers/slots/slots_2.webp'
      : '/stickers/slots/slots_2_static.webp';

    const leftReelSrc = isSpinning
      ? `/stickers/slots/slots_${leftIdx}.webp?t=${animTimestamp}`
      : isWaiting
      ? '/stickers/slots/slots_8.webp'
      : `/stickers/slots/slots_${isJackpot ? 4 : leftIdx}_static.webp`;

    const centerReelSrc = isSpinning
      ? `/stickers/slots/slots_${centerIdx}.webp?t=${animTimestamp}`
      : isWaiting
      ? '/stickers/slots/slots_14.webp'
      : `/stickers/slots/slots_${isJackpot ? 10 : centerIdx}_static.webp`;

    const rightReelSrc = isSpinning
      ? `/stickers/slots/slots_${rightIdx}.webp?t=${animTimestamp}`
      : isWaiting
      ? '/stickers/slots/slots_20.webp'
      : `/stickers/slots/slots_${isJackpot ? 16 : rightIdx}_static.webp`;

    return (
      <div
        className={`telegram-dice-container slots-machine-container ${isWaiting ? 'is-waiting' : ''} ${isWin ? 'is-win' : ''}`}
        style={{
          width: `${size}px`,
          height: `${size}px`,
          position: 'relative',
          userSelect: 'none',
          pointerEvents: 'none',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          filter: isWin 
            ? 'drop-shadow(0 0 16px rgba(250, 204, 21, 0.45))'
            : isSpinning || isWaiting
            ? 'drop-shadow(0 4px 16px rgba(255, 255, 255, 0.2))'
            : 'drop-shadow(0 4px 14px rgba(0, 0, 0, 0.45))'
        }}
      >
        {/* Layer 0: Slot machine cabinet body */}
        <svg
          viewBox="0 0 200 200"
          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', zIndex: 0, pointerEvents: 'none' }}
        >
          <defs>
            <linearGradient id="slotBodyGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#3c4252" />
              <stop offset="50%" stopColor="#262a36" />
              <stop offset="100%" stopColor="#181b24" />
            </linearGradient>
            <linearGradient id="slotTrimGrad" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stopColor="#facc15" />
              <stop offset="50%" stopColor="#eab308" />
              <stop offset="100%" stopColor="#ca8a04" />
            </linearGradient>
          </defs>
          {/* Main cabinet */}
          <rect x="14" y="38" width="152" height="134" rx="18" fill="url(#slotBodyGrad)" stroke="url(#slotTrimGrad)" strokeWidth="3.5" />
          {/* Top arch */}
          <path d="M 48 38 C 48 16, 132 16, 132 38 Z" fill="#262a36" stroke="url(#slotTrimGrad)" strokeWidth="3" />
          {/* Inner reel recess */}
          <rect x="22" y="50" width="136" height="96" rx="10" fill="#11131a" stroke="#4b5563" strokeWidth="1.5" />
          {/* Bottom control panel */}
          <rect x="26" y="152" width="128" height="12" rx="6" fill="#141720" stroke="#374151" strokeWidth="1" />
          <circle cx="44" cy="158" r="3" fill="#ef4444" />
          <circle cx="56" cy="158" r="3" fill="#eab308" />
          <circle cx="68" cy="158" r="3" fill="#10b981" />
          <rect x="96" y="155" width="44" height="6" rx="3" fill="#0b0d12" stroke="#4b5563" strokeWidth="0.8" />
          {/* Base feet */}
          <rect x="26" y="172" width="24" height="7" rx="3" fill="#1f2937" />
          <rect x="130" y="172" width="24" height="7" rx="3" fill="#1f2937" />
        </svg>

        {/* Layer 1: Slot machine background */}
        <img
          src={bgSrc}
          alt="Slots Background"
          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain', zIndex: 1 }}
        />

        {/* Layer 2: Left reel */}
        <img
          key={`left_${leftReelSrc}_${animTimestamp}`}
          src={leftReelSrc}
          alt="Left Reel"
          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain', zIndex: 2 }}
        />

        {/* Layer 3: Center reel */}
        <img
          key={`center_${centerReelSrc}_${animTimestamp}`}
          src={centerReelSrc}
          alt="Center Reel"
          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain', zIndex: 2 }}
        />

        {/* Layer 4: Right reel */}
        <img
          key={`right_${rightReelSrc}_${animTimestamp}`}
          src={rightReelSrc}
          alt="Right Reel"
          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain', zIndex: 2 }}
        />

        {/* Layer 5: Frame */}
        <img
          key={`frame_${frameSrc}_${animTimestamp}`}
          src={frameSrc}
          alt="Slots Frame"
          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain', zIndex: 3 }}
        />

        {/* Layer 6: Animated Lever on the right */}
        <svg
          viewBox="0 0 200 200"
          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', zIndex: 4, pointerEvents: 'none' }}
        >
          {/* Lever base mount */}
          <rect x="166" y="88" width="12" height="32" rx="5" fill="#4b5563" stroke="#9ca3af" strokeWidth="1.5" />
          {/* Lever arm + red knob */}
          <g style={{
            transformOrigin: '172px 104px',
            transform: (isSpinning || isWaiting) ? 'scaleY(-0.75) translateY(-10px)' : 'scaleY(1)',
            transition: 'transform 0.35s cubic-bezier(0.34, 1.56, 0.64, 1)'
          }}>
            <line x1="174" y1="104" x2="184" y2="52" stroke="#d1d5db" strokeWidth="5" strokeLinecap="round" />
            <circle cx="185" cy="48" r="9.5" fill="#ef4444" stroke="#fca5a5" strokeWidth="1.5" />
          </g>
        </svg>
      </div>
    );
  }

  // ─── Standard dice games: dice, darts, bowling, basketball, football ───
  const folder = gameId;
  let stickerSrc = '';

  if (animPhase === 'result_anim' && resultValue) {
    stickerSrc = `/stickers/${folder}/${folder}_${resultValue}.webp?t=${animTimestamp}`;
  } else if (animPhase === 'result_static' && resultValue) {
    stickerSrc = `/stickers/${folder}/${folder}_${resultValue}_static.webp`;
  } else {
    stickerSrc = `/stickers/${folder}/${folder}_idle_static.webp`;
  }

  const isWaiting = animPhase === 'waiting';

  return (
    <div
      className={`telegram-dice-container ${isWaiting ? 'is-waiting' : ''} ${isWin ? 'is-win' : ''} ${animPhase === 'result_anim' ? 'is-result-anim' : ''}`}
      style={{
        width: `${size}px`,
        height: `${size}px`,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        position: 'relative',
        userSelect: 'none',
        pointerEvents: 'none'
      }}
    >
      <img
        key={`${folder}_${animPhase}_${resultValue || 0}_${animTimestamp}`}
        src={stickerSrc}
        alt={gameId}
        style={{
          width: '100%',
          height: '100%',
          objectFit: 'contain',
          filter: isWin
            ? 'drop-shadow(0 0 16px rgba(0, 230, 153, 0.45))'
            : isWaiting
            ? 'drop-shadow(0 4px 16px rgba(255, 255, 255, 0.15))'
            : 'drop-shadow(0 4px 14px rgba(0, 0, 0, 0.45))',
        }}
      />
    </div>
  );
}
