/**
 * Blog motion constants + keyframe styles injected once on the page.
 */

export const EASE = "cubic-bezier(0.4, 0, 0.2, 1)";

export const MOTION_STYLES = `
  @keyframes lynky-flow {
    to { stroke-dashoffset: -16; }
  }

  .lynky-flow-line {
    animation: lynky-flow 1.3s linear infinite;
  }

  @media (prefers-reduced-motion: reduce) {
    .lynky-flow-line {
      animation: none !important;
    }
  }
`;