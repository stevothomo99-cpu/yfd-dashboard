// Small "AI" pill shown next to an agent user's name (staff.is_agent,
// migration 034) wherever a task's assignee is rendered, so nobody mistakes
// an agent's work queue for a person's. When the agent has an avatar
// (agents.avatar_url, migration 035) it sits just before the pill.
export default function AiBadge({ avatarUrl }: { avatarUrl?: string | null }) {
  return (
    <span style={{ display: "inline-flex", alignItems: "center", marginLeft: "6px", verticalAlign: "middle" }}>
      {avatarUrl ? (
        // Plain <img>: a 18px static file from public/, nothing for
        // next/image to optimise.
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={avatarUrl}
          alt=""
          width={18}
          height={18}
          style={{ width: "18px", height: "18px", borderRadius: "50%", marginRight: "4px", display: "block" }}
        />
      ) : null}
      <span
        title="AI agent"
        style={{
          display: "inline-block",
          padding: "0 5px",
          borderRadius: "4px",
          background: "#efe8fb",
          color: "#6b3fb8",
          fontSize: "10px",
          fontWeight: 600,
          lineHeight: "16px",
          letterSpacing: "0.3px",
        }}
      >
        AI
      </span>
    </span>
  );
}
