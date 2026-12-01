import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, COLUMN_TYPES, type TableColumn, type TableDef, type RowsResponse } from '../../lib/api';
import { Button, Card, ErrorBox, Input, Select, Spinner, Textarea, labelCls } from '../../components/ui';

const EMPTY_COL: TableColumn = { name: '', type: 'text', nullable: true };

interface Policy {
  id: string;
  role: 'anon' | 'authenticated';
  operation: 'select' | 'insert' | 'update' | 'delete';
  allowed: boolean;
  filter_column: string | null;
  filter_value: string | null;
}

const POLICY_OPERATIONS: Policy['operation'][] = ['select', 'insert', 'update', 'delete'];

function parseValue(raw: string, type: TableColumn['type']): unknown {
  if (raw === '') return null;
  switch (type) {
    case 'integer':
    case 'real': {
      const n = Number(raw);
      if (Number.isNaN(n)) throw new Error(`"${raw}" is not a valid ${type}`);
      return n;
    }
    case 'boolean':
      return raw === 'true';
    case 'jsonb':
      return JSON.parse(raw);
    default:
      return raw;
  }
}

export default function TablesTab({ ref, apiKey }: { ref: string; apiKey: string | null }) {
  const [tables, setTables] = useState<TableDef[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [rows, setRows] = useState<Record<string, unknown>[]>([]);
  const [rowsCount, setRowsCount] = useState(0);
  const [rowsLoading, setRowsLoading] = useState(false);
  const [rowsError, setRowsError] = useState<string | null>(null);

  // Create-table form. NOTE: the backend auto-adds `id` (uuid) and
  // `created_at` columns and rejects a user column named `id`
  // ("column name reserved: id"), so do not include them here.
  const [newName, setNewName] = useState('');
  const [columns, setColumns] = useState<TableColumn[]>([
    { name: 'title', type: 'text', nullable: false },
  ]);
  const [creating, setCreating] = useState(false);

  // Insert-row form (one string per column)
  const [rowValues, setRowValues] = useState<Record<string, string>>({});
  const [inserting, setInserting] = useState(false);
  const [insertError, setInsertError] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // ALTER TABLE: add / drop a column on the selected table.
  const [addColName, setAddColName] = useState('');
  const [addColType, setAddColType] = useState<TableColumn['type']>('text');
  const [addColNullable, setAddColNullable] = useState(true);
  const [addColFk, setAddColFk] = useState(false);
  const [addColFkTable, setAddColFkTable] = useState('');
  const [addColFkColumn, setAddColFkColumn] = useState('id');
  const [addColFkOnDelete, setAddColFkOnDelete] = useState<'cascade' | 'set null' | 'restrict'>('cascade');
  const [altering, setAltering] = useState(false);
  const [alterError, setAlterError] = useState<string | null>(null);
  const [droppingCol, setDroppingCol] = useState<string | null>(null);

  // Row-level security policies for the selected table.
  const [policies, setPolicies] = useState<Policy[]>([]);
  const [policiesError, setPoliciesError] = useState<string | null>(null);
  const [policyRole, setPolicyRole] = useState<'anon' | 'authenticated'>('anon');
  const [policyOp, setPolicyOp] = useState<Policy['operation']>('select');
  const [policyAllowed, setPolicyAllowed] = useState(false);
  const [policyFilterCol, setPolicyFilterCol] = useState('');
  const [policyFilterVal, setPolicyFilterVal] = useState('');
  const [savingPolicy, setSavingPolicy] = useState(false);

  const loadPolicies = useCallback(async () => {
    if (!selected) return;
    setPoliciesError(null);
    try {
      const list = await api<Policy[]>(`/api/v1/${ref}/tables/${selected}/policies`);
      setPolicies(list);
    } catch (err) {
      setPoliciesError(err instanceof Error ? err.message : 'Failed to load policies');
    }
  }, [ref, selected]);

  useEffect(() => {
    if (selected) loadPolicies();
  }, [selected, loadPolicies]);

  async function savePolicy(e: FormEvent) {
    e.preventDefault();
    if (!selected) return;
    setSavingPolicy(true);
    setPoliciesError(null);
    try {
      await api(`/api/v1/${ref}/tables/${selected}/policies`, {
        method: 'POST',
        body: {
          role: policyRole,
          operation: policyOp,
          allowed: policyAllowed,
          filter_column: policyFilterCol.trim() || null,
          filter_value: policyFilterCol.trim() ? policyFilterVal : null,
        },
      });
      setPolicyFilterCol('');
      setPolicyFilterVal('');
      await loadPolicies();
    } catch (err) {
      setPoliciesError(err instanceof Error ? err.message : 'Failed to save policy');
    } finally {
      setSavingPolicy(false);
    }
  }

  async function deletePolicy(id: string) {
    if (!selected) return;
    setPoliciesError(null);
    try {
      await api(`/api/v1/${ref}/tables/${selected}/policies/${id}`, { method: 'DELETE' });
      await loadPolicies();
    } catch (err) {
      setPoliciesError(err instanceof Error ? err.message : 'Failed to delete policy');
    }
  }

  const loadTables = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await api<TableDef[]>(`/api/v1/${ref}/tables`);
      setTables(list);
      if (list.length > 0 && !selected) setSelected(list[0].name);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load tables');
    } finally {
      setLoading(false);
    }
  }, [ref]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    loadTables();
  }, [loadTables]);

  const selectedTable = tables.find((t) => t.name === selected);

  const loadRows = useCallback(async () => {
    if (!selected) return;
    if (!apiKey) {
      setRowsError('A project API key is required to read rows (SPEC: row reads use the api key). Paste it in the API Docs tab.');
      return;
    }
    setRowsLoading(true);
    setRowsError(null);
    try {
      const res = await api<RowsResponse>(`/api/v1/${ref}/tables/${selected}?limit=20&offset=0`, {
        apiKey,
        admin: false,
      });
      setRows(res.data ?? []);
      setRowsCount(res.count ?? res.data?.length ?? 0);
    } catch (err) {
      setRowsError(err instanceof Error ? err.message : 'Failed to load rows');
    } finally {
      setRowsLoading(false);
    }
  }, [ref, selected, apiKey]);

  useEffect(() => {
    if (selected) {
      setRows([]);
      setRowValues({});
      loadRows();
    }
  }, [selected, loadRows]);

  async function createTable(e: FormEvent) {
    e.preventDefault();
    // Drop an FK declaration whose target table was left empty.
    const cols = columns
      .filter((c) => c.name.trim() !== '')
      .map((c) => (c.references && !c.references.table ? { ...c, references: undefined } : c));
    if (!newName.trim() || cols.length === 0) {
      setError('Table name and at least one column are required.');
      return;
    }
    setCreating(true);
    setError(null);
    try {
      await api(`/api/v1/${ref}/tables`, {
        method: 'POST',
        body: { name: newName.trim(), columns: cols },
      });
      setNewName('');
      setColumns([{ ...EMPTY_COL }]);
      await loadTables();
      setSelected(newName.trim());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create table');
    } finally {
      setCreating(false);
    }
  }

  async function insertRow(e: FormEvent) {
    e.preventDefault();
    if (!selectedTable || !apiKey) return;
    setInserting(true);
    setInsertError(null);
    try {
      const row: Record<string, unknown> = {};
      for (const col of selectedTable.columns) {
        const raw = rowValues[col.name] ?? '';
        row[col.name] = parseValue(raw, col.type);
      }
      await api(`/api/v1/${ref}/tables/${selectedTable.name}`, { method: 'POST', apiKey, admin: false, body: row });
      setRowValues({});
      await loadRows();
    } catch (err) {
      setInsertError(err instanceof Error ? err.message : 'Failed to insert row');
    } finally {
      setInserting(false);
    }
  }

  async function addColumn(e: FormEvent) {
    e.preventDefault();
    if (!selectedTable || !addColName.trim()) return;
    setAltering(true);
    setAlterError(null);
    try {
      const body: Record<string, unknown> = {
        name: addColName.trim(),
        type: addColType,
        nullable: addColNullable,
      };
      if (addColFk && addColFkTable) {
        body.references = { table: addColFkTable, column: addColFkColumn.trim() || 'id', onDelete: addColFkOnDelete };
      }
      await api(`/api/v1/${ref}/tables/${selectedTable.name}/columns`, { method: 'POST', body });
      setAddColName('');
      setAddColFk(false);
      setAddColFkTable('');
      await loadTables();
      await loadRows();
    } catch (err) {
      setAlterError(err instanceof Error ? err.message : 'Failed to add column');
    } finally {
      setAltering(false);
    }
  }

  async function dropColumn(column: string) {
    if (!selectedTable) return;
    if (!window.confirm(`Drop column "${column}" from ${selectedTable.name}? Existing data in that column is lost.`)) return;
    setDroppingCol(column);
    setAlterError(null);
    try {
      await api(`/api/v1/${ref}/tables/${selectedTable.name}/columns/${column}`, { method: 'DELETE' });
      await loadTables();
      await loadRows();
    } catch (err) {
      setAlterError(err instanceof Error ? err.message : 'Failed to drop column');
    } finally {
      setDroppingCol(null);
    }
  }

  async function deleteRow(row: Record<string, unknown>) {
    if (!selectedTable || !apiKey) return;
    // SPEC: DELETE /api/v1/:ref/tables/:table?id=eq.<id> — assumes a column named `id`.
    const idVal = row['id'];
    if (idVal === undefined || idVal === null) {
      setRowsError('This row has no `id` column value, so the SPEC delete filter (?id=eq.<id>) cannot target it.');
      return;
    }
    setDeletingId(String(idVal));
    try {
      await api(`/api/v1/${ref}/tables/${selectedTable.name}?id=eq.${encodeURIComponent(String(idVal))}`, {
        method: 'DELETE',
        apiKey,
        admin: false,
      });
      await loadRows();
    } catch (err) {
      setRowsError(err instanceof Error ? err.message : 'Failed to delete row');
    } finally {
      setDeletingId(null);
    }
  }

  return (
    <div className="grid gap-6 lg:grid-cols-3">
      <div className="space-y-6 lg:col-span-1">
        <Card>
          <h2 className="mb-3 text-sm font-semibold text-zinc-100">Create table</h2>
          <form onSubmit={createTable} className="space-y-3">
            <div>
              <label className={labelCls} htmlFor="table-name">Table name</label>
              <Input
                id="table-name"
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="e.g. posts"
                pattern="[a-z0-9_]+"
                title="Lowercase letters, digits and underscores only (SPEC identifier rule)"
              />
              <p className="mt-1 text-xs text-zinc-500">
                The backend auto-adds <code className="font-mono">id</code> (uuid) and{' '}
                <code className="font-mono">created_at</code> — do not add a column named{' '}
                <code className="font-mono">id</code> (it is rejected as reserved).
              </p>
            </div>
            <div className="space-y-2">
              {columns.map((col, i) => (
                <div key={i} className="space-y-1 rounded-md border border-zinc-800/80 p-2">
                  <div className="flex gap-2">
                    <Input
                      value={col.name}
                      onChange={(e) => {
                        const next = [...columns];
                        next[i] = { ...next[i], name: e.target.value };
                        setColumns(next);
                      }}
                      placeholder="column name"
                      aria-label={`Column ${i + 1} name`}
                    />
                    <Select
                      value={col.type}
                      onChange={(e) => {
                        const next = [...columns];
                        next[i] = { ...next[i], type: e.target.value as TableColumn['type'] };
                        setColumns(next);
                      }}
                      aria-label={`Column ${i + 1} type`}
                      className="w-32 shrink-0"
                    >
                      {COLUMN_TYPES.map((t) => (
                        <option key={t} value={t}>{t}</option>
                      ))}
                    </Select>
                    <label className="flex shrink-0 items-center gap-1 text-xs text-zinc-400" title="Nullable">
                      <input
                        type="checkbox"
                        checked={col.nullable ?? true}
                        onChange={(e) => {
                          const next = [...columns];
                          next[i] = { ...next[i], nullable: e.target.checked };
                          setColumns(next);
                        }}
                      />
                      null
                    </label>
                    <Button
                      variant="secondary"
                      title="Foreign key — reference another table in this project"
                      onClick={() => {
                        const next = [...columns];
                        next[i] = col.references
                          ? { ...col, references: undefined }
                          : {
                              ...col,
                              references: {
                                table: tables[0]?.name ?? '',
                                column: 'id',
                                onDelete: 'cascade' as const,
                              },
                            };
                        setColumns(next);
                      }}
                    >
                      {col.references ? 'FK ✓' : 'FK'}
                    </Button>
                    <Button
                      variant="ghost"
                      onClick={() => setColumns(columns.filter((_, j) => j !== i))}
                      disabled={columns.length <= 1}
                      aria-label={`Remove column ${i + 1}`}
                    >
                      ✕
                    </Button>
                  </div>
                  {col.references && (
                    <div className="flex flex-wrap gap-2 pl-1">
                      <Select
                        value={col.references.table}
                        onChange={(e) => {
                          const next = [...columns];
                          next[i] = { ...next[i], references: { ...next[i].references!, table: e.target.value } };
                          setColumns(next);
                        }}
                        aria-label={`Column ${i + 1} references table`}
                        className="w-40"
                      >
                        <option value="">— target table —</option>
                        {tables.map((t) => (
                          <option key={t.name} value={t.name}>{t.name}</option>
                        ))}
                      </Select>
                      <Input
                        value={col.references.column}
                        onChange={(e) => {
                          const next = [...columns];
                          next[i] = { ...next[i], references: { ...next[i].references!, column: e.target.value } };
                          setColumns(next);
                        }}
                        placeholder="target column (id)"
                        aria-label={`Column ${i + 1} references column`}
                        className="w-32"
                      />
                      <Select
                        value={col.references.onDelete}
                        onChange={(e) => {
                          const next = [...columns];
                          next[i] = {
                            ...next[i],
                            references: {
                              ...next[i].references!,
                              onDelete: e.target.value as 'cascade' | 'set null' | 'restrict',
                            },
                          };
                          setColumns(next);
                        }}
                        aria-label={`Column ${i + 1} on delete`}
                        className="w-32"
                      >
                        <option value="cascade">cascade</option>
                        <option value="set null">set null</option>
                        <option value="restrict">restrict</option>
                      </Select>
                      <span className="self-center text-xs text-zinc-500">references → on delete</span>
                    </div>
                  )}
                </div>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <Button variant="secondary" onClick={() => setColumns([...columns, { ...EMPTY_COL }])}>
                + Add column
              </Button>
              <Button type="submit" disabled={creating || !newName.trim()}>
                {creating ? 'Creating…' : 'Create table'}
              </Button>
              <span className="text-xs text-zinc-500">{columns.length} column{columns.length === 1 ? '' : 's'} — no limit</span>
            </div>
          </form>
        </Card>

        <Card>
          <h2 className="mb-3 text-sm font-semibold text-zinc-100">Tables</h2>
          {loading ? (
            <Spinner label="Loading tables…" />
          ) : tables.length === 0 ? (
            <p className="text-sm text-zinc-400">No tables yet in this project.</p>
          ) : (
            <ul className="space-y-1">
              {tables.map((t) => (
                <li key={t.name}>
                  <button
                    type="button"
                    onClick={() => setSelected(t.name)}
                    className={`w-full rounded-md px-3 py-2 text-left text-sm ${
                      selected === t.name
                        ? 'bg-emerald-950 text-emerald-200'
                        : 'text-zinc-300 hover:bg-zinc-800'
                    }`}
                  >
                    <span className="font-mono">{t.name}</span>
                    <span className="ml-2 text-xs text-zinc-500">{t.columns.length} columns</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      <div className="space-y-6 lg:col-span-2">
        <ErrorBox error={error} />
        {!selectedTable ? (
          <Card>
            <p className="text-sm text-zinc-400">Select a table to view and insert rows.</p>
          </Card>
        ) : (
          <>
            <Card>
              <div className="mb-3 flex items-center justify-between">
                <h2 className="text-sm font-semibold text-zinc-100">
                  Rows in <span className="font-mono">{selectedTable.name}</span>
                  <span className="ml-2 text-xs font-normal text-zinc-500">{rowsCount} total</span>
                </h2>
                <Button variant="secondary" onClick={loadRows} disabled={rowsLoading}>
                  Refresh
                </Button>
              </div>
              <p className="mb-3 text-xs text-zinc-500">
                Columns:{' '}
                {selectedTable.columns
                  .map(
                    (c) =>
                      `${c.name}:${c.type}${c.references ? ` → ${c.references.table}.${c.references.column} (${c.references.onDelete})` : ''}`,
                  )
                  .join(', ')}
              </p>
              <ErrorBox error={rowsError} />
              {rowsLoading ? (
                <Spinner label="Loading rows…" />
              ) : rows.length === 0 ? (
                <p className="text-sm text-zinc-400">No rows yet (first 20 shown).</p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-sm">
                    <thead>
                      <tr className="border-b border-zinc-800 text-xs uppercase text-zinc-500">
                        {Object.keys(rows[0]).map((k) => (
                          <th key={k} className="px-2 py-2 font-medium">{k}</th>
                        ))}
                        <th className="px-2 py-2" />
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((row, i) => (
                        <tr key={i} className="border-b border-zinc-800/60">
                          {Object.keys(rows[0]).map((k) => (
                            <td key={k} className="max-w-xs truncate px-2 py-2 font-mono text-xs text-zinc-300">
                              {typeof row[k] === 'object' ? JSON.stringify(row[k]) : String(row[k] ?? '')}
                            </td>
                          ))}
                          <td className="px-2 py-2 text-right">
                            <Button
                              variant="danger"
                              disabled={deletingId === String(row['id'] ?? '')}
                              onClick={() => deleteRow(row)}
                            >
                              Delete
                            </Button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>

            <Card>
              <h2 className="mb-3 text-sm font-semibold text-zinc-100">
                Schema — alter table <span className="font-mono">{selectedTable.name}</span>
              </h2>
              <ul className="mb-3 space-y-1">
                {selectedTable.columns.map((c) => (
                  <li key={c.name} className="flex items-center justify-between gap-2 rounded-md border border-zinc-800 px-3 py-2 text-sm">
                    <span className="font-mono text-xs text-zinc-200">
                      {c.name}: {c.type}
                      {c.nullable === false ? ' NOT NULL' : ''}
                      {c.references ? ` → ${c.references.table}.${c.references.column} (on delete ${c.references.onDelete})` : ''}
                    </span>
                    {c.name !== 'id' && c.name !== 'created_at' ? (
                      <Button variant="danger" disabled={droppingCol === c.name} onClick={() => dropColumn(c.name)}>
                        Drop
                      </Button>
                    ) : (
                      <span className="text-xs text-zinc-500">reserved</span>
                    )}
                  </li>
                ))}
              </ul>
              <form onSubmit={addColumn} className="flex flex-wrap items-end gap-2">
                <div>
                  <label className={labelCls} htmlFor="add-col-name">New column</label>
                  <Input id="add-col-name" value={addColName} onChange={(e) => setAddColName(e.target.value)} placeholder="column name" />
                </div>
                <div>
                  <label className={labelCls} htmlFor="add-col-type">Type</label>
                  <Select id="add-col-type" value={addColType} onChange={(e) => setAddColType(e.target.value as TableColumn['type'])}>
                    {COLUMN_TYPES.map((t) => (
                      <option key={t} value={t}>{t}</option>
                    ))}
                  </Select>
                </div>
                <label className="flex items-center gap-2 pb-2 text-sm text-zinc-300">
                  <input type="checkbox" checked={addColNullable} onChange={(e) => setAddColNullable(e.target.checked)} />
                  Nullable
                </label>
                <label className="flex items-center gap-2 pb-2 text-sm text-zinc-300">
                  <input type="checkbox" checked={addColFk} onChange={(e) => setAddColFk(e.target.checked)} />
                  Foreign key
                </label>
                {addColFk && (
                  <>
                    <div>
                      <label className={labelCls} htmlFor="add-col-fk-table">References table</label>
                      <Select id="add-col-fk-table" value={addColFkTable} onChange={(e) => setAddColFkTable(e.target.value)}>
                        <option value="">— target table —</option>
                        {tables.map((t) => (
                          <option key={t.name} value={t.name}>{t.name}</option>
                        ))}
                      </Select>
                    </div>
                    <div>
                      <label className={labelCls} htmlFor="add-col-fk-col">References column</label>
                      <Input id="add-col-fk-col" value={addColFkColumn} onChange={(e) => setAddColFkColumn(e.target.value)} placeholder="id" />
                    </div>
                    <div>
                      <label className={labelCls} htmlFor="add-col-fk-del">On delete</label>
                      <Select id="add-col-fk-del" value={addColFkOnDelete} onChange={(e) => setAddColFkOnDelete(e.target.value as 'cascade' | 'set null' | 'restrict')}>
                        <option value="cascade">cascade</option>
                        <option value="set null">set null</option>
                        <option value="restrict">restrict</option>
                      </Select>
                    </div>
                  </>
                )}
                <Button type="submit" disabled={altering || !addColName.trim()}>
                  {altering ? 'Adding…' : 'Add column'}
                </Button>
              </form>
              <ErrorBox error={alterError} />
              <p className="mt-2 text-xs text-zinc-500">
                Dropping <code className="font-mono">id</code> and <code className="font-mono">created_at</code> is
                blocked by the backend — they are auto-added to every table.
              </p>
            </Card>

            <Card>
              <h2 className="mb-3 text-sm font-semibold text-zinc-100">Row-level security</h2>
              <p className="mb-3 text-xs leading-relaxed text-zinc-500">
                Policies control what the <code className="font-mono">anon</code> key and signed-in
                end-users (<code className="font-mono">authenticated</code>) may do. No policy =
                open (anyone with a key can read/write). The project API key and admin JWT always
                bypass policies. A policy with a filter only allows rows whose column equals the
                value.
              </p>
              <ErrorBox error={policiesError} />
              {policies.length === 0 ? (
                <p className="mb-3 text-sm text-zinc-400">No policies — this table is open.</p>
              ) : (
                <ul className="mb-3 space-y-1">
                  {policies.map((p) => (
                    <li key={p.id} className="flex items-center justify-between gap-2 rounded-md border border-zinc-800 px-3 py-2 text-sm">
                      <span className="font-mono text-xs text-zinc-200">
                        {p.role} · {p.operation} · {p.allowed ? 'allow' : 'deny'}
                        {p.filter_column ? ` · ${p.filter_column}=${p.filter_value}` : ''}
                      </span>
                      <Button variant="danger" onClick={() => deletePolicy(p.id)}>Delete</Button>
                    </li>
                  ))}
                </ul>
              )}
              <form onSubmit={savePolicy} className="flex flex-wrap items-end gap-2">
                <div>
                  <label className={labelCls} htmlFor="policy-role">Role</label>
                  <Select id="policy-role" value={policyRole} onChange={(e) => setPolicyRole(e.target.value as 'anon' | 'authenticated')}>
                    <option value="anon">anon</option>
                    <option value="authenticated">authenticated</option>
                  </Select>
                </div>
                <div>
                  <label className={labelCls} htmlFor="policy-op">Operation</label>
                  <Select id="policy-op" value={policyOp} onChange={(e) => setPolicyOp(e.target.value as Policy['operation'])}>
                    {POLICY_OPERATIONS.map((o) => (
                      <option key={o} value={o}>{o}</option>
                    ))}
                  </Select>
                </div>
                <label className="flex items-center gap-2 pb-2 text-sm text-zinc-300">
                  <input type="checkbox" checked={policyAllowed} onChange={(e) => setPolicyAllowed(e.target.checked)} />
                  Allow
                </label>
                <div>
                  <label className={labelCls} htmlFor="policy-filter-col">Filter column (optional)</label>
                  <Input id="policy-filter-col" value={policyFilterCol} onChange={(e) => setPolicyFilterCol(e.target.value)} placeholder="e.g. published" />
                </div>
                <div>
                  <label className={labelCls} htmlFor="policy-filter-val">Filter value</label>
                  <Input id="policy-filter-val" value={policyFilterVal} onChange={(e) => setPolicyFilterVal(e.target.value)} placeholder="e.g. true" />
                </div>
                <Button type="submit" disabled={savingPolicy}>
                  {savingPolicy ? 'Saving…' : 'Save policy'}
                </Button>
              </form>
            </Card>

            <Card>
              <h2 className="mb-3 text-sm font-semibold text-zinc-100">Insert row</h2>
              {!apiKey && (
                <p className="mb-3 text-sm text-amber-300">
                  A project API key is required to insert rows. Paste it in the API Docs tab.
                </p>
              )}
              <form onSubmit={insertRow} className="space-y-3">
                {selectedTable.columns.map((col) => (
                  <div key={col.name}>
                    <label className={labelCls} htmlFor={`row-${col.name}`}>
                      {col.name} <span className="text-zinc-500 normal-case">({col.type}{col.nullable === false ? ', required' : ''})</span>
                    </label>
                    {col.type === 'boolean' ? (
                      <Select
                        id={`row-${col.name}`}
                        value={rowValues[col.name] ?? ''}
                        onChange={(e) => setRowValues({ ...rowValues, [col.name]: e.target.value })}
                      >
                        <option value="">— null —</option>
                        <option value="true">true</option>
                        <option value="false">false</option>
                      </Select>
                    ) : col.type === 'text' || col.type === 'jsonb' ? (
                      // Long values need room: a resizable textarea instead of
                      // a single-line input, so 100 KB text / JSON fits.
                      <Textarea
                        id={`row-${col.name}`}
                        rows={3}
                        className="resize-y"
                        value={rowValues[col.name] ?? ''}
                        onChange={(e) => setRowValues({ ...rowValues, [col.name]: e.target.value })}
                        placeholder={col.type === 'jsonb' ? '{"key": "value"}' : ''}
                      />
                    ) : (
                      <Input
                        id={`row-${col.name}`}
                        value={rowValues[col.name] ?? ''}
                        onChange={(e) => setRowValues({ ...rowValues, [col.name]: e.target.value })}
                        placeholder={col.type === 'timestamp' ? '2026-01-01T00:00:00Z' : ''}
                      />
                    )}
                  </div>
                ))}
                <ErrorBox error={insertError} />
                <Button type="submit" disabled={inserting || !apiKey}>
                  {inserting ? 'Inserting…' : 'Insert row'}
                </Button>
              </form>
            </Card>
          </>
        )}
      </div>
    </div>
  );
}
