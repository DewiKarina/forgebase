import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api, COLUMN_TYPES, type TableColumn, type TableDef, type RowsResponse } from '../../lib/api';
import { Button, Card, ErrorBox, Input, Select, Spinner, labelCls } from '../../components/ui';

const EMPTY_COL: TableColumn = { name: '', type: 'text', nullable: true };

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
    const cols = columns.filter((c) => c.name.trim() !== '');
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
                <div key={i} className="flex gap-2">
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
                    variant="ghost"
                    onClick={() => setColumns(columns.filter((_, j) => j !== i))}
                    disabled={columns.length <= 1}
                    aria-label={`Remove column ${i + 1}`}
                  >
                    ✕
                  </Button>
                </div>
              ))}
            </div>
            <div className="flex gap-2">
              <Button variant="secondary" onClick={() => setColumns([...columns, { ...EMPTY_COL }])}>
                + Add column
              </Button>
              <Button type="submit" disabled={creating || !newName.trim()}>
                {creating ? 'Creating…' : 'Create table'}
              </Button>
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
                Columns: {selectedTable.columns.map((c) => `${c.name}:${c.type}`).join(', ')}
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
                    ) : (
                      <Input
                        id={`row-${col.name}`}
                        value={rowValues[col.name] ?? ''}
                        onChange={(e) => setRowValues({ ...rowValues, [col.name]: e.target.value })}
                        placeholder={col.type === 'jsonb' ? '{"key": "value"}' : col.type === 'timestamp' ? '2026-01-01T00:00:00Z' : ''}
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
