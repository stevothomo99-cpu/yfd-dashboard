// Small "AI" pill shown next to an agent user's name (staff.is_agent,
// migration 034) wherever a task's assignee is rendered, so nobody mistakes
// an agent's work queue for a person's.
export default function AiBadge() {
  return (
    <span
      title="AI agent"
      style={{
        display: "inline-block",
        marginLeft: "6px",
        padding: "0 5px",
        borderRadius: "4px",
        background: "#efe8fb",
        color: "#6b3fb8",
        fontSize: "10px",
        fontWeight: 600,
        lineHeight: "16px",
        letterSpacing: "0.3px",
        verticalAlign: "middle",
      }}
    >
      AI
    </span>
  );
}
