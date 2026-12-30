// The package's types entry points to dist/es, but the declaration lives in dist.
declare module 'clipper2-wasm/dist/es/clipper2z.js' {
  const createClipper: import('clipper2-wasm/dist/clipper2z').Clipper2ZFactoryFunction;
  export default createClipper;
}
