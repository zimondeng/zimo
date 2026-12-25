import { z } from "zod";

export const RpcErrorCodeSchema = z.enum([
  "INVALID_PARAMS",
  "WORKSPACE_NOT_ALLOWED",
  "APPROVAL_REQUIRED",
  "APPROVAL_MISMATCH",
  "DUPLICATE_DISPATCH",
  "TASK_ALREADY_RUNNING",
  "WORKER_UNAVAILABLE",
  "INVALID_STATE_TRANSITION",
  "EXECUTION_TIMEOUT",
  "UNSUPPORTED_CAPABILITY",
  "WORKSPACE_WRITE_CONFLICT",
  "INTERNAL_ERROR",
]);

export type RpcErrorCode = z.infer<typeof RpcErrorCodeSchema>;

export const RPC_ERROR_NUMERIC_CODES: Readonly<Record<RpcErrorCode, number>> = {
  INVALID_PARAMS: -32602,
  WORKSPACE_NOT_ALLOWED: -32001,
  APPROVAL_REQUIRED: -32002,
  APPROVAL_MISMATCH: -32003,
  DUPLICATE_DISPATCH: -32004,
  TASK_ALREADY_RUNNING: -32005,
  WORKER_UNAVAILABLE: -32006,
  INVALID_STATE_TRANSITION: -32007,
  EXECUTION_TIMEOUT: -32008,
  UNSUPPORTED_CAPABILITY: -32009,
  WORKSPACE_WRITE_CONFLICT: -32010,
  INTERNAL_ERROR: -32603,
};

export const RpcErrorDataSchema = z.object({
  errorCode: RpcErrorCodeSchema,
  details: z.unknown().optional(),
});

export type RpcErrorData = z.infer<typeof RpcErrorDataSchema>;

export const RpcErrorObjectSchema = z.object({
  code: z.number().int(),
  message: z.string().min(1),
  data: RpcErrorDataSchema,
});

export type RpcErrorObject = z.infer<typeof RpcErrorObjectSchema>;

export function createRpcErrorObject(
  errorCode: RpcErrorCode,
  message: string,
  details?: unknown,
): RpcErrorObject {
  return {
    code: RPC_ERROR_NUMERIC_CODES[errorCode],
    message,
    data: details === undefined ? { errorCode } : { errorCode, details },
  };
}

export class ZimoRpcError extends Error {
  readonly errorCode: RpcErrorCode;
  readonly numericCode: number;
  readonly details?: unknown;

  constructor(errorCode: RpcErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "ZimoRpcError";
    this.errorCode = errorCode;
    this.numericCode = RPC_ERROR_NUMERIC_CODES[errorCode];
    this.details = details;
  }

  toRpcErrorObject(): RpcErrorObject {
    return createRpcErrorObject(this.errorCode, this.message, this.details);
  }
}
