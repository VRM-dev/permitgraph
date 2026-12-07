// Vitest (through Vite) loads `?raw` imports as the file's text.
declare module "*?raw" {
  const content: string;
  export default content;
}
