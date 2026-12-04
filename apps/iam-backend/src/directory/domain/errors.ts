import { BAD_REQUEST, CONFLICT, NOT_FOUND } from "@iam/contracts-core/http";

export interface DomainBusinessErrorOptions {
  code: string;
  httpStatus: number;
}

export class DomainBusinessError extends Error {
  public code: string;
  public httpStatus: number;

  constructor(message: string, options: DomainBusinessErrorOptions) {
    super(message);
    this.name = new.target.name;
    this.code = options.code;
    this.httpStatus = options.httpStatus;
  }
}

export const DomainHttpStatus = {
  BadRequest: BAD_REQUEST,
  NotFound: NOT_FOUND,
  Conflict: CONFLICT,
} as const;
