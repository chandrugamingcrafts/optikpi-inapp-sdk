import { defineConfig } from 'tsup';

export default defineConfig([
  {
    entry: ['src/index.ts'],
    format: ['esm'],
    dts: true,
    sourcemap: true,
    clean: true,
    outDir: 'dist',
    target: 'es2020'
  },
  {
    entry: { 'optikpi-inapp': 'src/global.ts' },
    format: ['iife'],
    globalName: 'OptikpiInApp',
    minify: true,
    sourcemap: true,
    clean: false,
    outDir: 'dist',
    target: 'es2020'
  }
]);
