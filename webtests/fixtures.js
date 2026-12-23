// Fixtures shared by the browser tests.
import { Patch } from "../web/core/patch.js";
import { EMPTY_CONTENT } from "../web/core/chain.js";
import { concat } from "../web/core/codec.js";

// tests/test_chain.py empty_source(): the factory Empty content padded with zeros to 848 bytes
export const CHAIN_EMPTY_SOURCE = () => new Patch(concat(EMPTY_CONTENT, new Uint8Array(848 - EMPTY_CONTENT.length)));
