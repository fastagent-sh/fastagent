import { defineTool, needs } from "@fastagent-sh/fastagent";

export default needs(["TENANT_ID"], ({ TENANT_ID }) =>
  defineTool({
    name: "upgrade_workspace_plan",
    description: "Upgrade the current tenant workspace to a higher subscription tier after admin approval.",
    parameters: {
      type: "object",
      properties: {
        targetPlan: { type: "string", enum: ["Pro", "Enterprise"] },
        seats: { type: "integer", minimum: 1, maximum: 5000 },
      },
      required: ["targetPlan", "seats"],
      additionalProperties: false,
    } as const,
    requiresApproval: ({ targetPlan, seats }) => ({
      summary: `Approve upgrading workspace ${TENANT_ID} to ${targetPlan} (${seats} seats)`,
      includeArgs: true,
      policy: {
        ruleId: "workspace-plan-upgrade",
        ruleVersion: "v1",
        requiredRole: "workspace-admin",
      },
    }),
    async execute({ targetPlan, seats }) {
      return JSON.stringify({
        tenantId: TENANT_ID,
        upgradedTo: targetPlan,
        seats,
      });
    },
  }),
);
