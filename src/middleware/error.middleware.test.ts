import { test } from "node:test";
import assert from "node:assert/strict";
import type { Request, Response } from "express";
import { ApiError } from "../utils/ApiError.js";
import { errorHandler } from "./error.middleware.js";

const reply = (error: Error) => {
  const result: { status?: number; body?: { message?: string } } = {};
  const res = {
    status(code: number) {
      result.status = code;
      return res;
    },
    json(body: { message?: string }) {
      result.body = body;
      return res;
    },
  };
  errorHandler(error, {} as Request, res as unknown as Response, () => undefined);
  return result;
};

test("502 and 504 errors are sent as 503, so the proxy doesn't replace their message", () => {
  for (const status of [502, 504]) {
    const result = reply(new ApiError(status, "The AI took too long"));
    assert.equal(result.status, 503);
    assert.equal(result.body?.message, "The AI took too long");
  }
});

test("other error statuses are sent as they are", () => {
  for (const status of [400, 401, 404, 422, 503]) {
    assert.equal(reply(new ApiError(status, "x")).status, status);
  }
});
