// jsonwebtoken -> jwa -> buffer-equal-constant-time still reads the long-deprecated
// `SlowBuffer` export from "buffer", which recent Node versions have removed entirely.
// Without this, simply requiring jsonwebtoken crashes on startup. Must run before
// jsonwebtoken (or anything importing it) is required anywhere in the app.
import { Buffer } from "buffer";

const bufferModule = require("buffer");

if (!bufferModule.SlowBuffer) {
  bufferModule.SlowBuffer = function SlowBuffer(length: number) {
    return Buffer.alloc(length);
  };
}
