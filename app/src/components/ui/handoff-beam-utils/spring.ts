// Пружина для смешивания фаз луча. Полунеявный метод Эйлера с подшагами —
// устойчив при любом dt (в том числе после паузы вкладки) и не зависит от FPS.

export interface SpringConfig {
  stiffness: number;
  damping: number;
  mass: number;
}

export interface SpringState {
  x: number;
  v: number;
}

const MAX_SUBSTEP = 1 / 240;

/** Продвинуть пружину к target на dt секунд. Изменяет state на месте и возвращает его. */
export function stepSpring(state: SpringState, target: number, config: SpringConfig, dt: number): SpringState {
  if (!(dt > 0)) return state;
  const mass = config.mass > 0 ? config.mass : 1;
  const steps = Math.max(1, Math.ceil(dt / MAX_SUBSTEP));
  const h = dt / steps;
  for (let i = 0; i < steps; i++) {
    const force = -config.stiffness * (state.x - target) - config.damping * state.v;
    state.v += (force / mass) * h;
    state.x += state.v * h;
  }
  // Достаточно близко — фиксируем, чтобы не тянуть бесконечный хвост.
  if (Math.abs(state.x - target) < 1e-4 && Math.abs(state.v) < 1e-4) {
    state.x = target;
    state.v = 0;
  }
  return state;
}
