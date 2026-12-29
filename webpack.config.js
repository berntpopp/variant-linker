'use strict';
const path = require('path');
module.exports = {
  entry: './src/index.js',
  target: ['web', 'es2022'],
  output: {
    filename: 'variant-linker.bundle.js',
    path: path.resolve(__dirname, 'dist'),
    library: { name: 'VariantLinker', type: 'umd', export: 'default' },
    globalObject: 'globalThis',
  },
  resolve: {
    fallback: {
      fs: false,
      path: false,
      crypto: false,
      os: false,
      readline: false,
      zlib: false,
      stream: false,
    },
  },
  performance: { hints: false },
  mode: 'production',
};
