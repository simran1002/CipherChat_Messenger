/**
 * Test double for framer-motion: plain elements with the animation props dropped, and an
 * AnimatePresence that unmounts at once. The real library sets `opacity: 0` inline on mount
 * and keeps exiting nodes around, which makes visibility and absence assertions unreliable
 * in jsdom. Use as: vi.mock("framer-motion", async () => (await import("../test/motionMock")).motionMock())
 */
import * as React from "react";

const MOTION_ONLY = new Set([
  "initial", "animate", "exit", "transition", "variants", "layout", "layoutId",
  "whileHover", "whileTap", "whileFocus", "whileDrag", "whileInView", "viewport",
  "drag", "dragConstraints", "onAnimationStart", "onAnimationComplete",
]);

type AnyProps = Record<string, unknown>;

export function motionMock() {
  const cache = new Map<string, React.ComponentType<AnyProps>>();
  const motion = new Proxy({} as Record<string, React.ComponentType<AnyProps>>, {
    get(_target, prop: string | symbol) {
      const tag = String(prop);
      let component = cache.get(tag);
      if (!component) {
        const Plain = React.forwardRef<HTMLElement, AnyProps>((props, ref) => {
          const domProps: AnyProps = { ref };
          for (const [k, v] of Object.entries(props)) if (!MOTION_ONLY.has(k)) domProps[k] = v;
          return React.createElement(tag, domProps);
        });
        Plain.displayName = `motion.${tag}`;
        component = Plain as unknown as React.ComponentType<AnyProps>;
        cache.set(tag, component);
      }
      return component;
    },
  });
  const AnimatePresence = ({ children }: { children?: React.ReactNode }) => React.createElement(React.Fragment, null, children);
  const MotionConfig = AnimatePresence;
  return { motion, AnimatePresence, MotionConfig };
}
