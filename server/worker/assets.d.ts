declare module "*.wasm" { const module: WebAssembly.Module; export default module; }
declare module "*.bin" { const data: ArrayBuffer; export default data; }
declare module "*.flac" { const data: Uint8Array<ArrayBuffer>; export default data; }
declare module "*.html" { const html: string; export default html; }
declare module "*.css" { const css: string; export default css; }
declare module "*.js" { const script: string; export default script; }
