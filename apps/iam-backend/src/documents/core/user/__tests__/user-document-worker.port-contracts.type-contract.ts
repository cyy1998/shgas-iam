import type { createDocumentBuilder } from "../build/document-builder.service";
import type { createCurrentUserDocumentProjectionBundle } from "../worker";

type AssertAssignable<Port, _Provider extends Port> = true;

type _UserDocumentBuilder = AssertAssignable<
  ReturnType<ReturnType<typeof createCurrentUserDocumentProjectionBundle>["createBuilder"]>,
  ReturnType<typeof createDocumentBuilder>
>;
