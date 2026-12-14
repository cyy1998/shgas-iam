import { defineRelations } from "drizzle-orm";
import * as schema from "../schema";
import { coreRelations } from "./core";
import { logRelations } from "./log";
import { sessionRelations } from "./session";

export const relations = defineRelations(schema, (r) => ({
  ...coreRelations(r),
  ...logRelations(r),
  ...sessionRelations(r),
}));
