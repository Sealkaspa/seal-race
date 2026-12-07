// n8ao ships no type declarations; only the post-processing pass is used.
declare module 'n8ao' {
  export const N8AOPostPass: new (...args: unknown[]) => unknown;
}
