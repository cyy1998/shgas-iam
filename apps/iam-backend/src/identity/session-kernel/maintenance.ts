import {
  createMaintenanceInventory,
  createMaintenanceRemoval,
  createMaintenanceVerifier,
  type MaintenanceRemovalRedis,
  type MaintenanceScanInput,
  type MaintenanceScanRedis,
} from "@backend/platform/runtime/maintenance";
import { z } from "zod";

export {
  createMaintenanceInventory,
  createMaintenanceRemoval,
  createMaintenanceVerifier,
  type MaintenanceRemovalRedis,
  type MaintenanceScanInput,
  type MaintenanceScanRedis,
};

export type SessionInventoryRedis = MaintenanceScanRedis;
export type SessionMaintenanceRedis = MaintenanceRemovalRedis;
export type SessionInventoryInput = MaintenanceScanInput;

function ownerPrefix(namespace: string) {
  return `${z
    .string()
    .regex(/^[\w:-]+$/u)
    .parse(namespace)}:unified:`;
}

export function createSessionVerifier(redis: SessionInventoryRedis, namespace: string) {
  return createMaintenanceVerifier(redis, ownerPrefix(namespace));
}

export function createSessionInventory(redis: SessionInventoryRedis, namespace: string) {
  return createMaintenanceInventory(redis, ownerPrefix(namespace));
}

export function createSessionMaintenance(redis: SessionMaintenanceRedis, namespace: string) {
  return createMaintenanceRemoval(redis, ownerPrefix(namespace));
}
