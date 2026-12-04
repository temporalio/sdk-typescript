const { isPromise } = require('node:util/types');
const { requirePrebuilt } = require('./common');
const typescriptExports = require('./lib/index');
const { convertFromNamedError } = require('./lib/errors');

/**
 * Wraps calls to native functions to convert "named errors" to the correct error types.
 */
function wrapErrors(fn) {
  return (...args) => {
    try {
      let res = fn(...args);
      if (isPromise(res)) {
        return res.catch((e) => {
          throw convertFromNamedError(e, false);
        });
      }
      return res;
    } catch (e) {
      throw convertFromNamedError(e, true);
    }
  };
}
let wrapper = (f) => wrapErrors(f);

/**
 * Wraps calls to native functions to add tracing logs.
 *
 * To enable, set the `TEMPORAL_TRACE_NATIVE_CALLS` environment variable to `true`.
 *
 * IMPORTANT: This is meant for internal SDK debugging only.
 */
if (process.env.TEMPORAL_TRACE_NATIVE_CALLS?.toLowerCase() === 'true') {
  // Generate a random 5-character ID for the current "execution"
  let execId = Math.random().toString(36).slice(-5);
  let callSequence = 100000;
  const objectIds = new WeakMap();
  let objectSequence = 0;
  const pending = new Map();

  // Only describe object identities, never options, payloads, or credentials.
  function identity(value) {
    if (value === null || typeof value !== 'object') return undefined;
    if (!objectIds.has(value)) objectIds.set(value, ++objectSequence);
    return `object:${objectIds.get(value)}`;
  }

  function log(callid, msg) {
    console.error(`${new Date().toISOString()} [call-to-bridge pid=${process.pid}] ${callid} ${msg}`);
  }

  // Do not trace these functions, they are way too verbose
  const ignoreList = ['get_time_of_day'];

  function wrapDebug(fn, fnname) {
    // Functions names looks like `temporal_sdk_typescript_bridge::logs::get_time_of_day`
    // Strip the path to retain only the function name
    fnname = fnname.substring(fnname.lastIndexOf('::') + 2);
    if (ignoreList.includes(fnname)) return fn;

    return (...args) => {
      let callid = `${execId}:${callSequence++}`;
      const handles = args.map(identity).filter(Boolean).join(',');
      const callSite = new Error(`Native call ${fnname} (${callid}; ${handles})`);

      function rejection(e) {
        const error = convertFromNamedError(e, false);
        if (error?.name === 'NativePromiseDroppedError' || error?.constructor?.name === 'NativePromiseDroppedError') {
          error.nativeCall = { callid, operation: fnname, handles, stack: callSite.stack };
          log(callid, `dropped promise created at:\n${callSite.stack}`);
        }
        return error;
      }

      try {
        log(callid, `${fnname}(${handles}) - calling in`);
        if (fnname === 'runtime_shutdown') {
          log(callid, `runtime shutdown; pending calls: ${JSON.stringify([...pending])}`);
        }

        let res = fn(...args);

        if (isPromise(res)) {
          pending.set(callid, { operation: fnname, handles });
          log(callid, `${fnname}() - received promise`);
          return res.then(
            (x) => {
              pending.delete(callid);
              log(callid, `${fnname}() - promise resolved ${identity(x) ?? ''}`);
              return x;
            },
            (e) => {
              pending.delete(callid);
              log(callid, `${fnname}() - promise rejected with ${e}`);
              throw rejection(e);
            }
          );
        } else {
          log(callid, `${fnname}() - returned ${identity(res) ?? ''}`);
        }

        return res;
      } catch (e) {
        log(callid, `${fnname}() - threw an error ${e}`);
        throw convertFromNamedError(e, true);
      }
    };
  }

  wrapper = (f) => wrapDebug(wrapErrors(f), f.name);
}

try {
  const native = Object.fromEntries(Object.entries(requirePrebuilt()).map(([name, fn]) => [name, wrapper(fn)]));
  module.exports = { ...typescriptExports, native };
} catch (err) {
  throw err;
}
