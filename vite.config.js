import { defineConfig } from 'vite';

// GitHub Pages 项目页运行在 /<repo>/ 子路径下，使用相对 base，所有资源相对引用。
export default defineConfig({
  base: './',
  server: {
    port: 5173,
    strictPort: true,
  },
  preview: {
    port: 4174,
    strictPort: true,
  },
  build: {
    target: 'es2020',
    assetsInlineLimit: 0,
  },
});
