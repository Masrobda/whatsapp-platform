// dashboard/app/components/ZoomableImage.tsx
'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

const MIN = 1;
const MAX = 6;

export default function ZoomableImage({ src, alt }: { src: string; alt: string }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  const [pos, setPos] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);

  const dragRef = useRef({ x: 0, y: 0, px: 0, py: 0 });
  const pinchRef = useRef<{ dist: number; scale: number } | null>(null);
  const lastTapRef = useRef(0);

  const clampScale = (s: number) => Math.min(MAX, Math.max(MIN, s));

  const clampPos = useCallback(
    (p: { x: number; y: number }, s: number) => {
      const el = containerRef.current;
      if (!el || s <= 1) return { x: 0, y: 0 };
      const rect = el.getBoundingClientRect();
      const maxX = (rect.width * (s - 1)) / 2;
      const maxY = (rect.height * (s - 1)) / 2;
      return {
        x: Math.max(-maxX, Math.min(maxX, p.x)),
        y: Math.max(-maxY, Math.min(maxY, p.y)),
      };
    },
    []
  );

  const reset = useCallback(() => {
    setScale(1);
    setPos({ x: 0, y: 0 });
  }, []);

  // Molette (desktop)
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const factor = Math.exp(-e.deltaY * 0.0015);
      setScale((s) => clampScale(s * factor));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  // Recentre quand on dézoome
  useEffect(() => {
    setPos((p) => clampPos(p, scale));
  }, [scale, clampPos]);

  // ── Touch ──
  const onTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length === 2) {
      const [a, b] = [e.touches[0], e.touches[1]];
      const dist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      pinchRef.current = { dist, scale };
      setDragging(false);
      return;
    }

    if (e.touches.length === 1) {
      // Double-tap
      const now = Date.now();
      if (now - lastTapRef.current < 300) {
        lastTapRef.current = 0;
        if (scale > 1.01) reset();
        else setScale(2.5);
        return;
      }
      lastTapRef.current = now;

      if (scale > 1) {
        dragRef.current = {
          x: e.touches[0].clientX,
          y: e.touches[0].clientY,
          px: pos.x,
          py: pos.y,
        };
        setDragging(true);
      }
    }
  };

  const onTouchMove = (e: React.TouchEvent) => {
    if (e.touches.length === 2 && pinchRef.current) {
      const [a, b] = [e.touches[0], e.touches[1]];
      const dist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      const ratio = dist / pinchRef.current.dist;
      setScale(clampScale(pinchRef.current.scale * ratio));
    } else if (e.touches.length === 1 && dragging) {
      const dx = e.touches[0].clientX - dragRef.current.x;
      const dy = e.touches[0].clientY - dragRef.current.y;
      setPos(clampPos({ x: dragRef.current.px + dx, y: dragRef.current.py + dy }, scale));
    }
  };

  const onTouchEnd = () => {
    setDragging(false);
    pinchRef.current = null;
  };

  // ── Souris (desktop) ──
  const onMouseDown = (e: React.MouseEvent) => {
    if (scale <= 1) return;
    dragRef.current = { x: e.clientX, y: e.clientY, px: pos.x, py: pos.y };
    setDragging(true);
  };
  const onMouseMove = (e: React.MouseEvent) => {
    if (!dragging) return;
    const dx = e.clientX - dragRef.current.x;
    const dy = e.clientY - dragRef.current.y;
    setPos(clampPos({ x: dragRef.current.px + dx, y: dragRef.current.py + dy }, scale));
  };
  const onMouseUp = () => setDragging(false);

  return (
    <div className="relative">
      <div
        ref={containerRef}
        className="rounded-2xl overflow-hidden shadow-2xl border border-white/10 bg-black select-none"
        style={{
          touchAction: 'none', // empêche le zoom page, on gère le nôtre
          cursor: scale > 1 ? (dragging ? 'grabbing' : 'grab') : 'zoom-in',
        }}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={onTouchEnd}
        onMouseDown={onMouseDown}
        onMouseMove={onMouseMove}
        onMouseUp={onMouseUp}
        onMouseLeave={onMouseUp}
        onDoubleClick={() => (scale > 1.01 ? reset() : setScale(2.5))}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={src}
          alt={alt}
          draggable={false}
          style={{
            transform: `translate(${pos.x}px, ${pos.y}px) scale(${scale})`,
            transition: dragging || pinchRef.current ? 'none' : 'transform 0.15s ease-out',
            transformOrigin: 'center center',
          }}
          className="w-full h-auto block"
        />
      </div>

      {/* Barre de contrôles */}
      <div className="mt-3 flex items-center justify-center gap-2">
        <button
          type="button"
          onClick={() => setScale((s) => clampScale(s / 1.5))}
          disabled={scale <= 1.01}
          className="w-10 h-10 rounded-full bg-slate-700 text-white text-lg disabled:opacity-40"
          aria-label="Dézoomer"
        >
          −
        </button>
        <button
          type="button"
          onClick={reset}
          className="px-4 h-10 rounded-full bg-slate-700 text-white text-sm font-semibold min-w-[72px]"
          aria-label="Réinitialiser"
        >
          {Math.round(scale * 100)}%
        </button>
        <button
          type="button"
          onClick={() => setScale((s) => clampScale(s * 1.5))}
          disabled={scale >= MAX - 0.01}
          className="w-10 h-10 rounded-full bg-slate-700 text-white text-lg disabled:opacity-40"
          aria-label="Zoomer"
        >
          +
        </button>
      </div>
    </div>
  );
}
