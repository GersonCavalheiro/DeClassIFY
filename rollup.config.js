// rollup.config.js
import svelte from 'rollup-plugin-svelte';
import resolve from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';
import css from 'rollup-plugin-css-only';
import terser from '@rollup/plugin-terser';
import json from '@rollup/plugin-json';
import nodePolyfills from 'rollup-plugin-node-polyfills';
import { cp, readFile, writeFile } from 'node:fs/promises';
const production = !process.env.ROLLUP_WATCH;

const pdfjsAssets = {
	name: 'pdfjs-assets',
	async writeBundle() {
		const files = [
			'LICENSE', 'build/pdf.min.mjs', 'build/pdf.worker.min.mjs',
			'cmaps', 'standard_fonts', 'iccs', 'wasm'
		];
		await Promise.all(files.map(file => cp(
			`node_modules/pdfjs-dist/${file}`, `public/build/pdfjs/${file}`, { recursive: true }
		)));
	}
};
const optionalPdfHandler = {
	name: 'optional-pdf-handler',
	async writeBundle() {
		const outputPath = 'build/pdf-viewer-extension';
		await cp('public', outputPath, { recursive: true });
		const manifest = JSON.parse(await readFile('public/manifest.json', 'utf8'));
		manifest.mime_types_handler = { 'application/pdf': { handler_url: 'pdf-viewer.html' } };
		await writeFile(`${outputPath}/manifest.json`, JSON.stringify(manifest, null, 2) + '\n');
	}
};

/* ------- shared plugin list ------- */
const basePlugins = (cssFile) => [
	json(),
	svelte({ compilerOptions: { dev: !production } }),
	css({ output: cssFile }),
	resolve({ browser: true, dedupe: ['svelte'], exportConditions: ['svelte'], preferBuiltins: false }),
	commonjs(),
	nodePolyfills(),
	production && terser()
];

/* -------------------------------------------------
   1) CONTENT‑SCRIPT BUILD  (single file, no imports)
--------------------------------------------------*/
const contentBuild = {
	input: 'src/main.js',
	output: {
		file: 'public/build/main.js',
		format: 'iife',
		sourcemap: !production
	},
	plugins: [...basePlugins('bundle.css'), pdfjsAssets],
	watch: { clearScreen: false }
};

/* -------------------------------------------------
   2) EXTENSION PAGES / MULTI‑PAGE BUILD (ESM)
--------------------------------------------------*/
const pagesBuild = {
	input: {
		'extension-popup': 'src/extension-popup.js',
		'pdf-viewer': 'src/pdf-viewer.js',
	},
	output: {
		dir: 'public/build',
		format: 'esm',
		sourcemap: !production,
		entryFileNames: '[name].js',
		chunkFileNames: 'chunks/[name]-[hash].js'
	},
	plugins: [
		...basePlugins('pages.css'),
		process.env.BUILD_PDF_HANDLER && optionalPdfHandler
	],
	watch: { clearScreen: false }
};

export default [contentBuild, pagesBuild];
