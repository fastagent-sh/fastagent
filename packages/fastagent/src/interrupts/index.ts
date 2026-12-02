/**
 * Public internal facade for serving-layer human-in-the-loop interrupts (`./store.ts` + `./coordinator.ts`).
 */
export {
  type ApprovalVerificationContext,
  type ApprovalVerificationResult,
  type VerifyApprovalHook,
  createInterruptCoordinator,
} from "./coordinator.ts";
export {
  type InterruptStore,
  memoryInterruptStore,
  postgresInterruptStore,
  sqliteInterruptStore,
} from "./store.ts";
