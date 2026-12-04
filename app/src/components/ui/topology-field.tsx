"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useReducedMotion } from "motion/react";
import { cn } from "@/lib/utils";
import { seededRandom } from "./handoff-beam-utils/random";

// TopologyField (AI-менеджер). Нативная интеграция canvas-эффекта из пользовательского
// референса: сфера из 120 узлов (Фибоначчи), связи при расстоянии < 0.45, вращение и
// пульсация. Three.js из npm, без CDN и без чужой demo-страницы. Параметры узлов
// стабильны (seed). Время — по elapsed, а не по кадрам. Пауза вне экрана и на скрытой
// вкладке. DPR ≤ 2. При отсутствии WebGL остаётся тёмный фон.

const NODES = 120;
const LINK_DISTANCE = 0.45;
const SEED = 120_314;
const ROT_Y_PER_SEC = 0.0018 * 60;
const ROT_Z_PER_SEC = 0.0006 * 60;
const DPR_CAP = 2;
const MAX_DT = 0.1;

const subscribeNoop = () => () => {};

export function TopologyField({ className }: { className?: string }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [unavailable, setUnavailable] = useState(false);
  const reducedPref = useReducedMotion();
  const mounted = useSyncExternalStore(subscribeNoop, () => true, () => false);
  const reduce = mounted && reducedPref === true;

  useEffect(() => {
    const host = hostRef.current;
    const canvas = canvasRef.current;
    if (!host || !canvas) return;
    let disposed = false;
    let cleanup: (() => void) | null = null;

    void import("three").then((THREE) => {
      if (disposed) return;
      let renderer: InstanceType<typeof THREE.WebGLRenderer>;
      try {
        renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: "low-power" });
      } catch {
        setUnavailable(true);
        return;
      }
      renderer.setClearColor(0x000000, 0);
      const scene = new THREE.Scene();
      scene.fog = new THREE.Fog(0x070707, 300, 950);
      const camera = new THREE.PerspectiveCamera(60, 1, 1, 2000);
      camera.position.z = 650;
      const group = new THREE.Group();
      group.rotation.x = 0.2;
      scene.add(group);

      const rand = seededRandom(SEED);
      const nodeGeo = new THREE.SphereGeometry(1, 12, 12);
      const nodes: { mesh: InstanceType<typeof THREE.Mesh>; material: InstanceType<typeof THREE.MeshBasicMaterial>; baseSize: number; pulseSpeed: number; pulseOffset: number }[] = [];
      for (let i = 0; i < NODES; i++) {
        const phi = Math.acos(-1 + (2 * i) / NODES);
        const theta = Math.sqrt(NODES * Math.PI) * phi;
        const material = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.9 });
        const mesh = new THREE.Mesh(nodeGeo, material);
        mesh.position.set(Math.cos(theta) * Math.sin(phi), Math.sin(theta) * Math.sin(phi), Math.cos(phi));
        group.add(mesh);
        nodes.push({
          mesh,
          material,
          baseSize: rand() * 1.5 + 1.0,
          // Исходная скорость задана на кадр при 60 fps — переводим в радианы в секунду.
          pulseSpeed: (rand() * 0.02 + 0.015) * 60,
          pulseOffset: rand() * Math.PI * 2,
        });
      }
      const linePos: number[] = [];
      const lineColors: number[] = [];
      for (let i = 0; i < NODES; i++) {
        for (let j = i + 1; j < NODES; j++) {
          const a = nodes[i].mesh.position;
          const b = nodes[j].mesh.position;
          const dist = a.distanceTo(b);
          if (dist < LINK_DISTANCE) {
            linePos.push(a.x, a.y, a.z, b.x, b.y, b.z);
            const alpha = (1 - dist / LINK_DISTANCE) * 0.8;
            lineColors.push(alpha, alpha, alpha, alpha, alpha, alpha);
          }
        }
      }
      const lineGeo = new THREE.BufferGeometry();
      lineGeo.setAttribute("position", new THREE.Float32BufferAttribute(linePos, 3));
      lineGeo.setAttribute("color", new THREE.Float32BufferAttribute(lineColors, 3));
      const lineMat = new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, opacity: 0.65 });
      group.add(new THREE.LineSegments(lineGeo, lineMat));

      let width = 0;
      let height = 0;
      let elapsed = 0;
      const pose = (t: number) => {
        group.rotation.y = t * ROT_Y_PER_SEC;
        group.rotation.z = t * ROT_Z_PER_SEC;
        const scale = group.scale.x || 1;
        for (const n of nodes) {
          const pulse = (Math.sin(t * n.pulseSpeed + n.pulseOffset) + 1) / 2;
          const s = (n.baseSize + pulse * 1.8) / scale;
          n.mesh.scale.set(s, s, s);
          n.material.opacity = 0.4 + pulse * 0.6;
        }
      };
      const render = () => renderer.render(scene, camera);
      const resize = () => {
        const rect = host.getBoundingClientRect();
        width = Math.max(1, Math.round(rect.width));
        height = Math.max(1, Math.round(rect.height));
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, DPR_CAP));
        renderer.setSize(width, height, false);
        camera.aspect = width / height;
        camera.updateProjectionMatrix();
        const wide = width > 768;
        const R = wide ? 380 : 200;
        group.scale.set(R, R, R);
        group.position.set(wide ? width * 0.2 : width * 0.12, wide ? -height * 0.05 : height * 0.12, 0);
        pose(elapsed);
        render();
      };

      let raf = 0;
      let last: number | null = null;
      let inView = true;
      let pageVisible = document.visibilityState === "visible";
      const tick = (now: number) => {
        raf = requestAnimationFrame(tick);
        const dt = last == null ? 0 : Math.min(MAX_DT, (now - last) / 1000);
        last = now;
        elapsed += dt;
        pose(elapsed);
        render();
      };
      const start = () => {
        if (raf || reduce || !inView || !pageVisible) return;
        last = null;
        raf = requestAnimationFrame(tick);
      };
      const stop = () => {
        if (raf) cancelAnimationFrame(raf);
        raf = 0;
      };
      const ro = new ResizeObserver(() => resize());
      ro.observe(host);
      const io = new IntersectionObserver((entries) => {
        inView = entries.some((e) => e.isIntersecting);
        if (inView) start();
        else stop();
      });
      io.observe(host);
      const onVisibility = () => {
        pageVisible = document.visibilityState === "visible";
        if (pageVisible) start();
        else stop();
      };
      document.addEventListener("visibilitychange", onVisibility);
      const onLost = (e: Event) => {
        e.preventDefault();
        stop();
        setUnavailable(true);
      };
      canvas.addEventListener("webglcontextlost", onLost);
      resize();
      start();

      cleanup = () => {
        stop();
        ro.disconnect();
        io.disconnect();
        document.removeEventListener("visibilitychange", onVisibility);
        canvas.removeEventListener("webglcontextlost", onLost);
        nodeGeo.dispose();
        lineGeo.dispose();
        lineMat.dispose();
        for (const n of nodes) n.material.dispose();
        renderer.dispose();
      };
    }).catch(() => {
      if (!disposed) setUnavailable(true);
    });

    return () => {
      disposed = true;
      cleanup?.();
    };
  }, [reduce]);

  return (
    <div ref={hostRef} className={cn("pointer-events-none fixed inset-0 -z-10 overflow-hidden bg-bg-deep", className)} aria-hidden="true" data-webgl={unavailable ? "unavailable" : "ok"}>
      {/* Мягкое нейтральное свечение за сферой — статичный градиент, без blur-фильтра. */}
      <div className="topology-glow absolute rounded-full" />
      {unavailable ? null : <canvas ref={canvasRef} className="topology-canvas absolute inset-0 h-full w-full" />}
    </div>
  );
}
