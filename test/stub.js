// test/stub.js — replace project modules with fakes, keyed by path under src/.
const Module = require('module');
const path   = require('path');

const SRC = path.resolve(__dirname, '..', 'src');
const fakes = new Map();
const origLoad = Module._load;

Module._load = function (request, parent, ...rest) {
  if (parent && request.startsWith('.')) {
    const abs = path.resolve(path.dirname(parent.filename), request).replace(/\.js$/, '');
    const key = path.relative(SRC, abs).split(path.sep).join('/');
    if (fakes.has(key)) return fakes.get(key);
  }
  return origLoad.call(this, request, parent, ...rest);
};

/** stub('shared/redis', {...}) — then load() the module under test. */
function stub(key, impl) { fakes.set(key, impl); }

/** Load a src module fresh (after stubs are set). */
function load(key) {
  const file = require.resolve(path.join(SRC, key));
  delete require.cache[file];
  return require(file);
}

module.exports = { stub, load };
