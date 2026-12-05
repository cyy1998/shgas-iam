export class NestedUnitOfWorkError extends Error {
  constructor() {
    super("A UnitOfWork transaction is already active");
    this.name = "NestedUnitOfWorkError";
  }
}
