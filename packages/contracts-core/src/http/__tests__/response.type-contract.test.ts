import { CommonErrorCode } from "../../enums/api-error-code";
import type { ApiEnvelope } from "../response";
import * as resp from "../response";

type IsAny<T> = 0 extends 1 & T ? true : false;
type IsEqual<TActual, TExpected> =
  (<T>() => T extends TActual ? 1 : 2) extends <T>() => T extends TExpected ? 1 : 2 ? true : false;
type Assert<T extends true> = T;
type AssertFalse<T extends false> = T;

const _typedSuccessEnvelope = resp.ok("user-info" as string);
const _typedNullSuccessEnvelope = resp.ok();
const _typedFailureEnvelope = resp.fail(CommonErrorCode.BadRequest, "请求失败", { requestId: "req-1" } as {
  requestId: string;
});

type _SuccessEnvelopeIsNotAny = AssertFalse<IsAny<typeof _typedSuccessEnvelope>>;
type _SuccessEnvelopePreservesData = Assert<IsEqual<typeof _typedSuccessEnvelope, ApiEnvelope<string, 200>>>;
type _NullSuccessEnvelopePreservesData = Assert<IsEqual<(typeof _typedNullSuccessEnvelope)["data"], null>>;
type _FailureEnvelopeIsNotAny = AssertFalse<IsAny<typeof _typedFailureEnvelope>>;
type _FailureEnvelopePreservesData = Assert<IsEqual<(typeof _typedFailureEnvelope)["data"], { requestId: string }>>;
type _ApiEnvelopePreservesData = Assert<IsEqual<ApiEnvelope<{ id: string }>["data"], { id: string }>>;
