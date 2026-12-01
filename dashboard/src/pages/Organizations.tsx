// Organizations (6.12) + team management (6.11): group projects under
// an organization, add existing users as members with a role
// (owner / admin / viewer), move projects in and out.

import { useCallback, useEffect, useState } from 'react';
import {
  api,
  getConsoleEmail,
  type Organization,
  type OrganizationDetail,
  type OrgRole,
  type Project,
} from '../lib/api';
import { Button, Card, ErrorBox, Input, Select, Spinner, labelCls } from '../components/ui';

export default function Organizations() {
  const email = getConsoleEmail();
  const [orgs, setOrgs] = useState<Organization[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [creating, setCreating] = useState(false);

  // Selected org detail.
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<OrganizationDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [memberEmail, setMemberEmail] = useState('');
  const [memberRole, setMemberRole] = useState<'admin' | 'viewer'>('admin');
  const [addingMember, setAddingMember] = useState(false);
  const [transferRef, setTransferRef] = useState('');
  const [transferring, setTransferring] = useState(false);
  const [myProjects, setMyProjects] = useState<Project[]>([]);

  const selectedOrg = orgs.find((o) => o.id === selectedId) ?? null;
  const myRole: OrgRole | null = selectedOrg?.role ?? null;

  const loadOrgs = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setOrgs(await api<Organization[]>('/api/v1/organizations'));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load organizations');
    } finally {
      setLoading(false);
    }
  }, []);

  const loadDetail = useCallback(async (id: string) => {
    setDetailLoading(true);
    setDetailError(null);
    try {
      setDetail(await api<OrganizationDetail>(`/api/v1/organizations/${id}`));
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : 'Failed to load organization');
      setDetail(null);
    } finally {
      setDetailLoading(false);
    }
  }, []);

  useEffect(() => {
    loadOrgs();
    api<Project[]>('/projects').then(setMyProjects).catch(() => setMyProjects([]));
  }, [loadOrgs]);

  useEffect(() => {
    if (selectedId) loadDetail(selectedId);
    else setDetail(null);
  }, [selectedId, loadDetail]);

  async function createOrg() {
    if (!newName.trim()) return;
    setCreating(true);
    setError(null);
    try {
      const org = await api<Organization>('/api/v1/organizations', {
        method: 'POST',
        body: { name: newName.trim() },
      });
      setNewName('');
      await loadOrgs();
      setSelectedId(org.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create organization');
    } finally {
      setCreating(false);
    }
  }

  async function addMember() {
    if (!selectedId || !memberEmail.trim()) return;
    setAddingMember(true);
    setDetailError(null);
    try {
      await api(`/api/v1/organizations/${selectedId}/members`, {
        method: 'POST',
        body: { email: memberEmail.trim(), role: memberRole },
      });
      setMemberEmail('');
      await loadDetail(selectedId);
      await loadOrgs();
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : 'Failed to add member');
    } finally {
      setAddingMember(false);
    }
  }

  async function changeRole(memberId: string, role: OrgRole) {
    if (!selectedId) return;
    setDetailError(null);
    try {
      await api(`/api/v1/organizations/${selectedId}/members/${memberId}`, {
        method: 'PATCH',
        body: { role },
      });
      await loadDetail(selectedId);
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : 'Failed to change role');
    }
  }

  async function removeMember(memberId: string, memberEmail: string) {
    if (!selectedId) return;
    if (!window.confirm(`Remove ${memberEmail} from this organization?`)) return;
    setDetailError(null);
    try {
      await api(`/api/v1/organizations/${selectedId}/members/${memberId}`, { method: 'DELETE' });
      await loadDetail(selectedId);
      await loadOrgs();
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : 'Failed to remove member');
    }
  }

  async function transferIn() {
    if (!selectedId || !transferRef.trim()) return;
    setTransferring(true);
    setDetailError(null);
    try {
      await api(`/api/v1/projects/${transferRef.trim()}/transfer`, {
        method: 'POST',
        body: { org_id: selectedId },
      });
      setTransferRef('');
      await loadDetail(selectedId);
      await loadOrgs();
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : 'Failed to move project into the organization');
    } finally {
      setTransferring(false);
    }
  }

  async function transferOut(ref: string) {
    if (!selectedId) return;
    if (!window.confirm(`Move project ${ref} out of this organization? It becomes a single-owner project again.`)) return;
    setDetailError(null);
    try {
      await api(`/api/v1/projects/${ref}/transfer`, {
        method: 'POST',
        body: { org_id: null },
      });
      await loadDetail(selectedId);
      await loadOrgs();
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : 'Failed to move project out of the organization');
    }
  }

  async function deleteOrg() {
    if (!selectedId || !detail) return;
    if (!window.confirm(`Delete organization "${detail.name}"? Its projects become single-owner projects again.`)) return;
    setDetailError(null);
    try {
      await api(`/api/v1/organizations/${selectedId}`, { method: 'DELETE' });
      setSelectedId(null);
      setDetail(null);
      await loadOrgs();
    } catch (err) {
      setDetailError(err instanceof Error ? err.message : 'Failed to delete organization');
    }
  }

  return (
    <div className="space-y-6">
      <Card>
        <h2 className="mb-1 text-sm font-semibold text-zinc-100">Organizations</h2>
        <p className="mb-3 text-xs leading-relaxed text-zinc-500">
          Group projects under an organization and share them with other users. Roles:{' '}
          <strong className="text-zinc-300">owner</strong> (everything, including member
          management), <strong className="text-zinc-300">admin</strong> (full project access,
          no member management), <strong className="text-zinc-300">viewer</strong> (read-only —
          any write is rejected with 403). A project with no organization behaves as before:
          owned by one user only.
        </p>
        <div className="mb-3 flex flex-wrap items-end gap-2">
          <div>
            <label className={labelCls} htmlFor="org-name">Organization name</label>
            <Input id="org-name" value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="Acme Studio" />
          </div>
          <Button onClick={createOrg} disabled={creating || !newName.trim()}>
            {creating ? 'Creating…' : 'Create organization'}
          </Button>
        </div>
        <ErrorBox error={error} />
        {loading ? (
          <Spinner label="Loading organizations…" />
        ) : orgs.length === 0 ? (
          <p className="text-sm text-zinc-400">No organizations yet — create one above.</p>
        ) : (
          <ul className="space-y-2">
            {orgs.map((o) => (
              <li key={o.id}>
                <button
                  type="button"
                  onClick={() => setSelectedId(selectedId === o.id ? null : o.id)}
                  className={`block w-full rounded-md border px-3 py-2 text-left text-sm ${
                    selectedId === o.id ? 'border-emerald-700 bg-emerald-950/40' : 'border-zinc-800 hover:bg-zinc-900'
                  }`}
                >
                  <span className="font-medium text-zinc-100">{o.name}</span>{' '}
                  <code className="font-mono text-xs text-zinc-500">{o.slug}</code>
                  <span className="ml-2 rounded-full bg-zinc-800 px-2 py-0.5 text-xs text-zinc-300">
                    your role: {o.role}
                  </span>
                  <span className="ml-2 text-xs text-zinc-500">
                    {o.project_count} project{o.project_count === 1 ? '' : 's'}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {selectedId && (
        <Card>
          {detailLoading ? (
            <Spinner label="Loading organization…" />
          ) : detail ? (
            <>
              <h2 className="mb-1 text-sm font-semibold text-zinc-100">
                {detail.name}{' '}
                <code className="font-mono text-xs text-zinc-500">{detail.slug}</code>
              </h2>
              <p className="mb-4 text-xs text-zinc-500">
                Your role: <strong className="text-zinc-300">{myRole ?? '—'}</strong>
                {myRole !== 'owner' && ' — only the owner can manage members.'}
              </p>
              <ErrorBox error={detailError} />

              <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-zinc-400">Members</h3>
              <ul className="mb-4 space-y-2">
                {detail.members.map((m) => (
                  <li key={m.console_user_id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-zinc-800 px-3 py-2 text-sm">
                    <span>
                      <span className="text-zinc-100">{m.email}</span>
                      {m.email === email && <span className="ml-2 text-xs text-zinc-500">(you)</span>}
                      <span className="ml-2 text-xs text-zinc-500">
                        joined {m.created_at ? new Date(m.created_at).toLocaleDateString() : '—'}
                      </span>
                    </span>
                    <span className="flex items-center gap-2">
                      {myRole === 'owner' && m.role !== 'owner' ? (
                        <>
                          <Select
                            value={m.role}
                            onChange={(e) => changeRole(m.console_user_id, e.target.value as OrgRole)}
                            aria-label={`Role for ${m.email}`}
                          >
                            <option value="admin">admin</option>
                            <option value="viewer">viewer</option>
                          </Select>
                          <Button variant="danger" onClick={() => removeMember(m.console_user_id, m.email)}>
                            Remove
                          </Button>
                        </>
                      ) : (
                        <span className="rounded-full bg-zinc-800 px-2 py-0.5 text-xs text-zinc-300">{m.role}</span>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
              {myRole === 'owner' && (
                <div className="mb-4 flex flex-wrap items-end gap-2">
                  <div>
                    <label className={labelCls} htmlFor="member-email">Add member (existing user email)</label>
                    <Input id="member-email" value={memberEmail} onChange={(e) => setMemberEmail(e.target.value)} placeholder="teammate@example.com" />
                  </div>
                  <div>
                    <label className={labelCls} htmlFor="member-role">Role</label>
                    <Select id="member-role" value={memberRole} onChange={(e) => setMemberRole(e.target.value as 'admin' | 'viewer')}>
                      <option value="admin">admin</option>
                      <option value="viewer">viewer</option>
                    </Select>
                  </div>
                  <Button onClick={addMember} disabled={addingMember || !memberEmail.trim()}>
                    {addingMember ? 'Adding…' : 'Add member'}
                  </Button>
                </div>
              )}

              <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-zinc-400">Projects in this organization</h3>
              {detail.projects.length === 0 ? (
                <p className="mb-4 text-sm text-zinc-400">No projects in this organization yet.</p>
              ) : (
                <ul className="mb-4 space-y-2">
                  {detail.projects.map((p) => (
                    <li key={p.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-zinc-800 px-3 py-2 text-sm">
                      <a href={`#/project/${encodeURIComponent(p.ref)}/overview`} className="text-emerald-300 hover:underline">
                        {p.name} <code className="font-mono text-xs text-zinc-500">{p.ref}</code>
                      </a>
                      {myRole === 'owner' && (
                        <Button variant="secondary" onClick={() => transferOut(p.ref)}>
                          Move out
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {myRole !== 'viewer' && (
                <div className="flex flex-wrap items-end gap-2">
                  <div>
                    <label className={labelCls} htmlFor="transfer-ref">Move one of your projects in (project ref)</label>
                    <Input
                      id="transfer-ref"
                      value={transferRef}
                      onChange={(e) => setTransferRef(e.target.value)}
                      placeholder="my-app"
                      list="org-transfer-projects"
                    />
                    <datalist id="org-transfer-projects">
                      {myProjects.map((p) => (
                        <option key={p.ref} value={p.ref}>{p.name}</option>
                      ))}
                    </datalist>
                  </div>
                  <Button onClick={transferIn} disabled={transferring || !transferRef.trim()}>
                    {transferring ? 'Moving…' : 'Move into organization'}
                  </Button>
                </div>
              )}
              {myRole === 'owner' && (
                <div className="mt-6 border-t border-zinc-800 pt-4">
                  <Button variant="danger" onClick={deleteOrg}>
                    Delete organization
                  </Button>
                  <p className="mt-2 text-xs text-zinc-500">
                    Projects in the organization become single-owner projects again; nothing else is deleted.
                  </p>
                </div>
              )}
            </>
          ) : (
            <ErrorBox error={detailError ?? 'Organization not found.'} />
          )}
        </Card>
      )}
    </div>
  );
}
