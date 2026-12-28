import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { apiGetTenantTypes, apiUpdateTenantLifecycle } from "../../lib/api/endpoints";
import { Button, Input, Select, Callout, platformToast } from "../../ui";
import { usePermission } from "../../lib/auth/PermissionContext";

const POLICIES = [
  { value: "follow_tier", label: "Follow the plan (new plan features reach this gym)" },
  { value: "snapshot", label: "Frozen snapshot (this gym keeps today's features)" },
];

/**
 * Gym type and lifetime entitlement policy for one gym.
 * Each change goes through the lifecycle endpoint so it lands on the audit trail.
 */
export default function TenantSubscriptionPanel({ tenant, onSaved }) {
  const canLifecycle = usePermission("tenants.lifecycle");
  const { data: types = [], isLoading } = useQuery({
    queryKey: ["platform", "tenant-types"],
    queryFn: () => apiGetTenantTypes().then((response) => response.data),
  });

  const currentTypeKey = tenant.tenantType?.key || "";
  const isLifetime = tenant.billing?.cycle === "lifetime";
  const savedPolicy = tenant.billing?.lifetime?.entitlementPolicy || "follow_tier";

  const [typeKey, setTypeKey] = useState(currentTypeKey);
  const [policy, setPolicy] = useState(savedPolicy);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(null);
  const [error, setError] = useState(null);
  const [overLimit, setOverLimit] = useState(null);

  const selectableTypes = types.filter((type) => type.isActive !== false || type.key === currentTypeKey);

  const typeDirty = Boolean(typeKey) && typeKey !== currentTypeKey;
  const policyDirty = isLifetime && policy !== savedPolicy;

  const run = async (action, payload, successMessage) => {
    const trimmed = reason.trim();
    if (trimmed.length < 5) {
      setError("Add a reason of at least 5 characters. It is stored on this gym's audit trail.");
      return;
    }
    setSaving(action);
    setError(null);
    try {
      await apiUpdateTenantLifecycle(tenant.id || tenant._id, { action, reason: trimmed, ...payload });
      platformToast.success(successMessage);
      setOverLimit(null);
      setReason("");
      onSaved?.();
    } catch (err) {
      if (err?.code === "PLAN_DOWNGRADE_OVER_LIMIT") {
        setOverLimit({ action, payload, message: err.message });
      } else {
        setError(err?.message || "Could not save this change");
      }
    } finally {
      setSaving(null);
    }
  };

  const saveType = (force = false) =>
    run("change_type", { newTypeKey: typeKey, ...(force ? { force: true } : {}) }, `Type changed for ${tenant.name}`);

  if (isLoading) return null;

  return (
    <div className="space-y-3 rounded-xl border border-[var(--platform-border-subtle)] bg-[var(--platform-surface)] p-4">
      <div>
        <h3 className="text-sm font-semibold text-[var(--platform-text-primary)]">Gym type</h3>
        <p className="mt-0.5 text-xs text-[var(--platform-text-muted)]">
          Changing the type changes the features, roles, limits, and price this gym receives. Per-gym overrides and role access you customised stay as they are.
        </p>
      </div>

      {error && <Callout variant="danger" className="text-xs">{error}</Callout>}
      {overLimit && (
        <Callout variant="warning" className="text-xs">
          <div className="space-y-2">
            <p>{overLimit.message}</p>
            <Button
              type="button"
              size="xs"
              variant="outline"
              loading={saving === overLimit.action}
              onClick={() => saveType(true)}
            >
              Apply anyway
            </Button>
          </div>
        </Callout>
      )}

      <div className="grid gap-3 md:grid-cols-2">
        <div className="space-y-1.5">
          <label className="block text-[11px] font-semibold uppercase tracking-wider text-[var(--platform-text-muted)]" htmlFor="tenant-type">
            Type
          </label>
          <Select id="tenant-type" value={typeKey} onChange={(event) => setTypeKey(event.target.value)} disabled={!canLifecycle}>
            {!currentTypeKey && <option value="">{tenant.plan?.name || "No type"} (old plan)</option>}
            {selectableTypes.map((type) => (
              <option key={type.key} value={type.key}>
                {type.name} ({type.key})
              </option>
            ))}
          </Select>
          <Button
            type="button"
            size="xs"
            variant="primary"
            disabled={!canLifecycle || !typeDirty}
            loading={saving === "change_type"}
            onClick={() => saveType(false)}
          >
            Change type
          </Button>
        </div>

        <div className="space-y-1.5">
          <label className="block text-[11px] font-semibold uppercase tracking-wider text-[var(--platform-text-muted)]" htmlFor="tenant-policy">
            Lifetime entitlements
          </label>
          {isLifetime ? (
            <>
              <Select id="tenant-policy" value={policy} onChange={(event) => setPolicy(event.target.value)} disabled={!canLifecycle}>
                {POLICIES.map((item) => (
                  <option key={item.value} value={item.value}>{item.label}</option>
                ))}
              </Select>
              <Button
                type="button"
                size="xs"
                variant="primary"
                disabled={!canLifecycle || !policyDirty}
                loading={saving === "change_entitlement_policy"}
                onClick={() =>
                  run("change_entitlement_policy", { entitlementPolicy: policy }, `Entitlement policy changed for ${tenant.name}`)
                }
              >
                Change policy
              </Button>
            </>
          ) : (
            <p className="text-xs text-[var(--platform-text-muted)]">Only applies to lifetime gyms.</p>
          )}
        </div>
      </div>

      {canLifecycle && (typeDirty || policyDirty) && (
        <div className="max-w-xl">
          <label className="mb-1.5 block text-[11px] font-semibold uppercase tracking-wider text-[var(--platform-text-muted)]" htmlFor="tenant-subscription-reason">
            Reason
          </label>
          <Input
            id="tenant-subscription-reason"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            placeholder="Why this change is being made"
            className="text-xs"
          />
        </div>
      )}

      {!canLifecycle && (
        <Callout variant="neutral" className="text-xs">
          Changing a gym's type requires the tenants lifecycle permission.
        </Callout>
      )}
    </div>
  );
}
