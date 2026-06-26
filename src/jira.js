// Jira Cloud REST client: read a ticket, post a comment back.
import { writeFileSync } from "node:fs";
import { config, requireEnv } from "./config.js";

function authHeader() {
  const email = requireEnv("JIRA_EMAIL");
  const token = requireEnv("JIRA_API_TOKEN");
  return "Basic " + Buffer.from(`${email}:${token}`).toString("base64");
}

async function api(path, options = {}) {
  const url = `${config.jira.baseUrl}/rest/api/3${path}`;
  const res = await fetch(url, {
    ...options,
    headers: {
      Authorization: authHeader(),
      Accept: "application/json",
      "Content-Type": "application/json",
      ...options.headers,
    },
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Jira ${options.method || "GET"} ${path} -> ${res.status}: ${body.slice(0, 500)}`);
  }
  return res.status === 204 ? null : res.json();
}

// Atlassian Document Format -> plain text (good enough for a mission brief).
function adfToText(node) {
  if (!node) return "";
  if (typeof node === "string") return node;
  if (node.type === "text") return node.text || "";
  const children = (node.content || []).map(adfToText).join("");
  if (node.type === "paragraph" || node.type === "heading") return children + "\n";
  if (node.type === "listItem") return "- " + children;
  if (node.type === "hardBreak") return "\n";
  return children;
}

export async function getIssue(key) {
  const data = await api(`/issue/${encodeURIComponent(key)}?fields=summary,description,status,issuetype,labels,attachment`);
  const f = data.fields;
  return {
    key: data.key,
    summary: f.summary || "",
    description: adfToText(f.description).trim(),
    status: f.status?.name || "",
    type: f.issuetype?.name || "",
    labels: f.labels || [],
    attachments: (f.attachment || []).map((a) => ({
      filename: a.filename,
      mimeType: a.mimeType,
      size: a.size,
      url: a.content, // authenticated download URL
    })),
    url: `${config.jira.baseUrl}/browse/${data.key}`,
  };
}

// Download an attachment (authenticated) to a local file path.
export async function downloadAttachment(url, destPath) {
  const res = await fetch(url, { headers: { Authorization: authHeader() } });
  if (!res.ok) throw new Error(`download -> ${res.status}`);
  writeFileSync(destPath, Buffer.from(await res.arrayBuffer()));
}

// Returns ticket keys matching a JQL query. Uses the enhanced /search/jql endpoint,
// falling back to the legacy /search if the instance doesn't support it.
export async function searchIssueKeys(jql, max = 50) {
  try {
    const data = await api(`/search/jql`, {
      method: "POST",
      body: JSON.stringify({ jql, maxResults: max, fields: ["summary"] }),
    });
    return (data.issues || []).map((i) => i.key);
  } catch {
    const data = await api(`/search?jql=${encodeURIComponent(jql)}&maxResults=${max}&fields=summary`);
    return (data.issues || []).map((i) => i.key);
  }
}

// Like searchIssueKeys, but also returns each issue's `updated` timestamp so the
// daemon can tell whether a ticket changed since it last processed it.
export async function searchIssues(jql, max = 50) {
  try {
    const data = await api(`/search/jql`, {
      method: "POST",
      body: JSON.stringify({ jql, maxResults: max, fields: ["summary", "updated"] }),
    });
    return (data.issues || []).map((i) => ({ key: i.key, updated: i.fields?.updated }));
  } catch {
    const data = await api(`/search?jql=${encodeURIComponent(jql)}&maxResults=${max}&fields=summary,updated`);
    return (data.issues || []).map((i) => ({ key: i.key, updated: i.fields?.updated }));
  }
}

// Human comments on a ticket (newest last), excluding the tool's own 🤖 updates.
export async function getComments(key, limit = 10) {
  const data = await api(`/issue/${encodeURIComponent(key)}/comment`);
  const all = (data.comments || []).map((c) => ({
    author: c.author?.displayName || "",
    created: c.created,
    text: adfToText(c.body).trim(),
  }));
  return all.filter((c) => c.text && !c.text.startsWith("🤖")).slice(-limit);
}

export async function getTransitions(key) {
  const data = await api(`/issue/${encodeURIComponent(key)}/transitions`);
  return data.transitions || [];
}

// Moves a ticket to a status by name (matches transition name or destination status name).
export async function transitionIssue(key, targetStatusName) {
  const transitions = await getTransitions(key);
  const want = targetStatusName.toLowerCase();
  const t = transitions.find(
    (x) => x.name?.toLowerCase() === want || x.to?.name?.toLowerCase() === want
  );
  if (!t) {
    throw new Error(
      `No transition to "${targetStatusName}". Available: ${transitions.map((x) => x.name).join(", ") || "none"}`
    );
  }
  await api(`/issue/${encodeURIComponent(key)}/transitions`, {
    method: "POST",
    body: JSON.stringify({ transition: { id: t.id } }),
  });
}

export async function addComment(key, text) {
  const body = {
    body: {
      type: "doc",
      version: 1,
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    },
  };
  await api(`/issue/${encodeURIComponent(key)}/comment`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}
