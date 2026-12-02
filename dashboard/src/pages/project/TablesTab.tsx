import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { api, COLUMN_TYPES, type TableColumn, type TableDef, type RowsResponse } from '../../lib/api';
import { Button, Card, CodeEditor, ErrorBox, Input, Select, Spinner, labelCls, looksLikeJson } from '../../components/ui';

const EMPTY_COL: TableColumn = { name: '', type: 'text', nullable: true };

interface Policy {
  id: string;
  role: 'anon' | 'authenticated';
  operation: 'select' | 'insert' | 'update' | 'delete';
  allowed: boolean;
  filter_column: string | null;
  filter_value: string | null;
}

interface IndexRow {
  name: string;
  definition: string;
  unique: boolean;
}

interface TriggerRow {
  name: string;
  timing: string;
  events: string[];
  function_name: string;
}

interface RpcFunctionRow {
  name: string;
  args: { name: string; type: string }[];
  returns: string;
  language: string;
}

interface ColumnPrivilege {
  id: string;
  column_name: string;
  role: 'anon' | 'authenticated';
  can_read: boolean;
  can_write: boolean;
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
  const [page, setPage] = useState(0);
  const PAGE_SIZE = 20;

  // 8.2 Spreadsheet view: server-side search / filter / sort. Every
  // query below is sent to the row-list endpoint — the UI never filters
  // a fetched page client-side and pretends it searched the table.
  const [searchInput, setSearchInput] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [filterCol, setFilterCol] = useState('');
  const [filterOp, setFilterOp] = useState('eq');
  const [filterVal, setFilterVal] = useState('');
  const [sortCol, setSortCol] = useState('');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');

  // 8.2 Inline row edit: click a cell to edit it in place; Enter saves
  // via PATCH ?id=eq.<id>, Escape cancels. Errors are shown, not swallowed.
  const [editingCell, setEditingCell] = useState<{ id: string; column: string } | null>(null);
  const [editValue, setEditValue] = useState('');
  const [editError, setEditError] = useState<string | null>(null);
  const [savingCell, setSavingCell] = useState(false);
  // Enter and blur can both fire for one edit — dedupe the PATCH.
  const saveInFlight = useRef(false);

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
  const [addColDimensions, setAddColDimensions] = useState(3);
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

  // Vector columns are only offered when the vector extension is enabled
  // on the server (Extensions page). Without it, creating a vector column
  // would fail server-side with an honest 400.
  const [vectorEnabled, setVectorEnabled] = useState(false);
  useEffect(() => {
    api<{ name: string; installed: boolean }[]>('/api/v1/extensions')
      .then((list) => setVectorEnabled(list.some((e) => e.name === 'vector' && e.installed)))
      .catch(() => setVectorEnabled(false));
  }, []);
  const typeOptions = vectorEnabled ? COLUMN_TYPES : COLUMN_TYPES.filter((t) => t !== 'vector');

  // Indexes for the selected table.
  const [indexes, setIndexes] = useState<IndexRow[]>([]);
  const [indexesError, setIndexesError] = useState<string | null>(null);
  const [idxCols, setIdxCols] = useState<string[]>([]);
  const [idxUnique, setIdxUnique] = useState(false);
  const [idxMethod, setIdxMethod] = useState<'btree' | 'hash' | 'gin'>('btree');
  const [creatingIdx, setCreatingIdx] = useState(false);

  // Triggers for the selected table (+ RPC functions that return trigger).
  const [triggers, setTriggers] = useState<TriggerRow[]>([]);
  const [triggersError, setTriggersError] = useState<string | null>(null);
  const [rpcFunctions, setRpcFunctions] = useState<RpcFunctionRow[]>([]);
  const [trgName, setTrgName] = useState('');
  const [trgTiming, setTrgTiming] = useState<'BEFORE' | 'AFTER'>('AFTER');
  const [trgEvents, setTrgEvents] = useState<string[]>(['INSERT']);
  const [trgFunction, setTrgFunction] = useState('');
  const [creatingTrg, setCreatingTrg] = useState(false);

  // Column privileges for the selected table.
  const [colPrivs, setColPrivs] = useState<ColumnPrivilege[]>([]);
  const [colPrivsError, setColPrivsError] = useState<string | null>(null);
  const [privColumn, setPrivColumn] = useState('');
  const [privRole, setPrivRole] = useState<'anon' | 'authenticated'>('anon');
  const [privCanRead, setPrivCanRead] = useState(false);
  const [privCanWrite, setPrivCanWrite] = useState(true);
  const [savingPriv, setSavingPriv] = useState(false);

  const loadIndexes = useCallback(async () => {
    if (!selected) return;
    setIndexesError(null);
    try {
      setIndexes(await api<IndexRow[]>(`/api/v1/${ref}/tables/${selected}/indexes`));
    } catch (err) {
      setIndexesError(err instanceof Error ? err.message : 'Failed to load indexes');
    }
  }, [ref, selected]);

  const loadTriggers = useCallback(async () => {
    if (!selected) return;
    setTriggersError(null);
    try {
      setTriggers(await api<TriggerRow[]>(`/api/v1/${ref}/tables/${selected}/triggers`));
      setRpcFunctions(await api<RpcFunctionRow[]>(`/api/v1/${ref}/rpc`));
    } catch (err) {
      setTriggersError(err instanceof Error ? err.message : 'Failed to load triggers');
    }
  }, [ref, selected]);

  const loadColPrivs = useCallback(async () => {
    if (!selected) return;
    setColPrivsError(null);
    try {
      setColPrivs(await api<ColumnPrivilege[]>(`/api/v1/${ref}/tables/${selected}/column-privileges`));
    } catch (err) {
      setColPrivsError(err instanceof Error ? err.message : 'Failed to load column privileges');
    }
  }, [ref, selected]);

  useEffect(() => {
    if (selected) {
      loadIndexes();
      loadTriggers();
      loadColPrivs();
      setIdxCols([]);
      setTrgFunction('');
    }
  }, [selected, loadIndexes, loadTriggers, loadColPrivs]);

  async function createIndex(e: FormEvent) {
    e.preventDefault();
    if (!selected || idxCols.length === 0) return;
    setCreatingIdx(true);
    setIndexesError(null);
    try {
      await api(`/api/v1/${ref}/tables/${selected}/indexes`, {
        method: 'POST',
        body: { columns: idxCols, unique: idxUnique, method: idxMethod },
      });
      setIdxCols([]);
      await loadIndexes();
    } catch (err) {
      setIndexesError(err instanceof Error ? err.message : 'Failed to create index');
    } finally {
      setCreatingIdx(false);
    }
  }

  async function dropIndex(name: string) {
    if (!selected) return;
    if (!window.confirm(`Drop index "${name}"?`)) return;
    try {
      await api(`/api/v1/${ref}/tables/${selected}/indexes/${name}`, { method: 'DELETE' });
      await loadIndexes();
    } catch (err) {
      setIndexesError(err instanceof Error ? err.message : 'Failed to drop index');
    }
  }

  async function createTrigger(e: FormEvent) {
    e.preventDefault();
    if (!selected || !trgName.trim() || !trgFunction || trgEvents.length === 0) return;
    setCreatingTrg(true);
    setTriggersError(null);
    try {
      await api(`/api/v1/${ref}/tables/${selected}/triggers`, {
        method: 'POST',
        body: { name: trgName.trim(), timing: trgTiming, events: trgEvents, function_name: trgFunction },
      });
      setTrgName('');
      await loadTriggers();
    } catch (err) {
      setTriggersError(err instanceof Error ? err.message : 'Failed to create trigger');
    } finally {
      setCreatingTrg(false);
    }
  }

  async function dropTrigger(name: string) {
    if (!selected) return;
    if (!window.confirm(`Drop trigger "${name}"?`)) return;
    try {
      await api(`/api/v1/${ref}/tables/${selected}/triggers/${name}`, { method: 'DELETE' });
      await loadTriggers();
    } catch (err) {
      setTriggersError(err instanceof Error ? err.message : 'Failed to drop trigger');
    }
  }

  async function saveColPriv(e: FormEvent) {
    e.preventDefault();
    if (!selected || !privColumn) return;
    setSavingPriv(true);
    setColPrivsError(null);
    try {
      await api(`/api/v1/${ref}/tables/${selected}/column-privileges`, {
        method: 'POST',
        body: { column: privColumn, role: privRole, can_read: privCanRead, can_write: privCanWrite },
      });
      await loadColPrivs();
    } catch (err) {
      setColPrivsError(err instanceof Error ? err.message : 'Failed to save column privilege');
    } finally {
      setSavingPriv(false);
    }
  }

  async function deleteColPriv(id: string) {
    if (!selected) return;
    try {
      await api(`/api/v1/${ref}/tables/${selected}/column-privileges/${id}`, { method: 'DELETE' });
      await loadColPrivs();
    } catch (err) {
      setColPrivsError(err instanceof Error ? err.message : 'Failed to delete column privilege');
    }
  }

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
      const params = new URLSearchParams();
      params.set('limit', String(PAGE_SIZE));
      params.set('offset', String(page * PAGE_SIZE));
      if (appliedSearch.trim()) params.set('search', appliedSearch.trim());
      if (filterCol && filterVal !== '') {
        params.set(filterCol, `${filterOp}.${filterVal}`);
      }
      if (sortCol) params.set('order', `${sortCol}.${sortDir}`);
      const res = await api<RowsResponse>(`/api/v1/${ref}/tables/${selected}?${params.toString()}`, {
        apiKey,
        console: false,
      });
      setRows(res.data ?? []);
      setRowsCount(res.count ?? res.data?.length ?? 0);
    } catch (err) {
      setRowsError(err instanceof Error ? err.message : 'Failed to load rows');
    } finally {
      setRowsLoading(false);
    }
  }, [ref, selected, apiKey, appliedSearch, filterCol, filterOp, filterVal, sortCol, sortDir, page]);

  // Reset the spreadsheet view when the selected table changes.
  useEffect(() => {
    if (!selected) return;
    setRows([]);
    setRowValues({});
    setPage(0);
    setSearchInput('');
    setAppliedSearch('');
    setFilterCol('');
    setFilterVal('');
    setSortCol('');
    setEditingCell(null);
  }, [selected]);

  useEffect(() => {
    if (selected) loadRows();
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
      await api(`/api/v1/${ref}/tables/${selectedTable.name}`, { method: 'POST', apiKey, console: false, body: row });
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
        ...(addColType === 'vector' ? { dimensions: addColDimensions } : {}),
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
        console: false,
      });
      await loadRows();
    } catch (err) {
      setRowsError(err instanceof Error ? err.message : 'Failed to delete row');
    } finally {
      setDeletingId(null);
    }
  }

  async function saveCell(row: Record<string, unknown>, column: string, raw: string) {
    if (!selectedTable || !apiKey) return;
    if (saveInFlight.current) return;
    const colDef = selectedTable.columns.find((c) => c.name === column);
    if (!colDef) return;
    const idVal = row['id'];
    if (idVal === undefined || idVal === null) {
      setEditError('This row has no `id`, so it cannot be updated.');
      return;
    }
    saveInFlight.current = true;
    setSavingCell(true);
    setEditError(null);
    try {
      const value = parseValue(raw, colDef.type);
      await api(`/api/v1/${ref}/tables/${selectedTable.name}?id=eq.${encodeURIComponent(String(idVal))}`, {
        method: 'PATCH',
        apiKey,
        console: false,
        body: { [column]: value },
      });
      setEditingCell(null);
      await loadRows();
    } catch (err) {
      setEditError(err instanceof Error ? err.message : 'Failed to save cell');
    } finally {
      setSavingCell(false);
      saveInFlight.current = false;
    }
  }

  function applyFilters(e: FormEvent) {
    e.preventDefault();
    setPage(0);
    // The loadRows effect re-runs when appliedSearch changes.
    setAppliedSearch(searchInput);
  }

  function clearFilters() {
    setSearchInput('');
    setAppliedSearch('');
    setFilterCol('');
    setFilterVal('');
    setSortCol('');
    setPage(0);
  }

  function toggleSort(column: string) {
    setPage(0);
    if (sortCol === column) {
      setSortDir(sortDir === 'asc' ? 'desc' : 'asc');
    } else {
      setSortCol(column);
      setSortDir('asc');
    }
  }

  function cellDisplay(value: unknown): string {
    if (value === null || value === undefined) return '';
    return typeof value === 'object' ? JSON.stringify(value) : String(value);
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
                  <div className="flex flex-wrap gap-2">
                    <Input
                      value={col.name}
                      onChange={(e) => {
                        const next = [...columns];
                        next[i] = { ...next[i], name: e.target.value };
                        setColumns(next);
                      }}
                      placeholder="column name"
                      aria-label={`Column ${i + 1} name`}
                      className="min-w-0 flex-1"
                    />
                    <Select
                      value={col.type}
                      onChange={(e) => {
                        const next = [...columns];
                        const t = e.target.value as TableColumn['type'];
                        next[i] = { ...next[i], type: t, dimensions: t === 'vector' ? (next[i].dimensions ?? 3) : undefined };
                        setColumns(next);
                      }}
                      aria-label={`Column ${i + 1} type`}
                      className="w-32 shrink-0"
                    >
                      {typeOptions.map((t) => (
                        <option key={t} value={t}>{t}</option>
                      ))}
                    </Select>
                    {col.type === 'vector' && (
                      <Input
                        type="number"
                        min={1}
                        max={2000}
                        value={col.dimensions ?? 3}
                        onChange={(e) => {
                          const next = [...columns];
                          next[i] = { ...next[i], dimensions: Number(e.target.value) || 3 };
                          setColumns(next);
                        }}
                        aria-label={`Column ${i + 1} dimensions`}
                        title="Vector dimensions (1–2000)"
                        className="w-20 shrink-0"
                      />
                    )}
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
              <form onSubmit={applyFilters} className="mb-3 flex flex-wrap items-end gap-2">
                <div>
                  <label className={labelCls} htmlFor="rows-search">Search all columns</label>
                  <Input
                    id="rows-search"
                    value={searchInput}
                    onChange={(e) => setSearchInput(e.target.value)}
                    placeholder="substring, server-side"
                  />
                </div>
                <div>
                  <label className={labelCls} htmlFor="rows-filter-col">Filter column</label>
                  <Select id="rows-filter-col" value={filterCol} onChange={(e) => setFilterCol(e.target.value)}>
                    <option value="">— none —</option>
                    {['id', 'created_at', ...selectedTable.columns.map((c) => c.name)].map((c) => (
                      <option key={c} value={c}>{c}</option>
                    ))}
                  </Select>
                </div>
                <div>
                  <label className={labelCls} htmlFor="rows-filter-op">Operator</label>
                  <Select id="rows-filter-op" value={filterOp} onChange={(e) => setFilterOp(e.target.value)}>
                    {['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like'].map((o) => (
                      <option key={o} value={o}>{o}</option>
                    ))}
                  </Select>
                </div>
                <div>
                  <label className={labelCls} htmlFor="rows-filter-val">Filter value</label>
                  <Input
                    id="rows-filter-val"
                    value={filterVal}
                    onChange={(e) => setFilterVal(e.target.value)}
                    placeholder={filterOp === 'like' ? '%pattern%' : 'value'}
                    disabled={!filterCol}
                  />
                </div>
                <Button type="submit" disabled={rowsLoading}>
                  Apply filters
                </Button>
                <Button variant="secondary" onClick={clearFilters} disabled={rowsLoading}>
                  Clear
                </Button>
              </form>
              <p className="mb-3 text-xs text-zinc-500">
                Search and filters run on the server (row-list endpoint). Click a column
                header to sort; click a cell to edit it in place.
              </p>
              <ErrorBox error={rowsError} />
              <ErrorBox error={editError} />
              {rowsLoading ? (
                <Spinner label="Loading rows…" />
              ) : rows.length === 0 ? (
                <p className="text-sm text-zinc-400">No rows match (page {page + 1}).</p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-sm">
                    <thead>
                      <tr className="border-b border-zinc-800 text-xs uppercase text-zinc-500">
                        {Object.keys(rows[0]).map((k) => (
                          <th key={k} className="px-2 py-2 font-medium">
                            <button
                              type="button"
                              onClick={() => toggleSort(k)}
                              title={`Sort by ${k}`}
                              className="hover:text-zinc-200"
                            >
                              {k}
                              {sortCol === k ? (sortDir === 'asc' ? ' ▲' : ' ▼') : ''}
                            </button>
                          </th>
                        ))}
                        <th className="px-2 py-2" />
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((row, i) => (
                        <tr key={i} className="border-b border-zinc-800/60">
                          {Object.keys(rows[0]).map((k) => {
                            const editable =
                              k !== 'id' &&
                              k !== 'created_at' &&
                              selectedTable.columns.some((c) => c.name === k);
                            const isEditing =
                              editingCell !== null &&
                              editingCell.id === String(row['id'] ?? '') &&
                              editingCell.column === k;
                            return (
                              <td
                                key={k}
                                className="max-w-xs truncate px-2 py-2 font-mono text-xs text-zinc-300"
                                title={editable ? 'Click to edit' : undefined}
                                onClick={() => {
                                  if (!editable) return;
                                  setEditError(null);
                                  setEditingCell({ id: String(row['id'] ?? ''), column: k });
                                  setEditValue(cellDisplay(row[k]));
                                }}
                              >
                                {isEditing ? (
                                  <Input
                                    autoFocus
                                    value={editValue}
                                    disabled={savingCell}
                                    onChange={(e) => setEditValue(e.target.value)}
                                    onClick={(e) => e.stopPropagation()}
                                    onKeyDown={(e) => {
                                      if (e.key === 'Enter') void saveCell(row, k, editValue);
                                      if (e.key === 'Escape') setEditingCell(null);
                                    }}
                                    onBlur={() => {
                                      if (editingCell) void saveCell(row, k, editValue);
                                    }}
                                  />
                                ) : (
                                  cellDisplay(row[k])
                                )}
                              </td>
                            );
                          })}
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
                  <div className="mt-3 flex items-center gap-2 text-xs text-zinc-400">
                    <Button
                      variant="secondary"
                      disabled={page === 0 || rowsLoading}
                      onClick={() => setPage(page - 1)}
                    >
                      ← Prev
                    </Button>
                    <span>
                      Page {page + 1} · {rowsCount} total
                    </span>
                    <Button
                      variant="secondary"
                      disabled={(page + 1) * PAGE_SIZE >= rowsCount || rowsLoading}
                      onClick={() => setPage(page + 1)}
                    >
                      Next →
                    </Button>
                  </div>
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
                    {typeOptions.map((t) => (
                      <option key={t} value={t}>{t}</option>
                    ))}
                  </Select>
                </div>
                {addColType === 'vector' && (
                  <div>
                    <label className={labelCls} htmlFor="add-col-dims">Dimensions</label>
                    <Input id="add-col-dims" type="number" min={1} max={2000} value={addColDimensions} onChange={(e) => setAddColDimensions(Number(e.target.value) || 3)} />
                  </div>
                )}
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
                open (anyone with a key can read/write). The project API key and console JWT always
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
              <h2 className="mb-3 text-sm font-semibold text-zinc-100">Indexes</h2>
              <ErrorBox error={indexesError} />
              {indexes.length === 0 ? (
                <p className="mb-3 text-sm text-zinc-400">No indexes besides the primary key.</p>
              ) : (
                <ul className="mb-3 space-y-1">
                  {indexes.map((ix) => (
                    <li key={ix.name} className="flex items-center justify-between gap-2 rounded-md border border-zinc-800 px-3 py-2 text-sm">
                      <span className="font-mono text-xs text-zinc-200">
                        {ix.name} {ix.unique ? '· unique' : ''}
                        <span className="block text-zinc-500">{ix.definition}</span>
                      </span>
                      {ix.name !== `${selectedTable.name}_pkey` && (
                        <Button variant="danger" onClick={() => dropIndex(ix.name)}>Drop</Button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              <form onSubmit={createIndex} className="flex flex-wrap items-end gap-2">
                <div>
                  <span className={labelCls}>Columns</span>
                  <div className="flex flex-wrap gap-3 pt-1">
                    {['id', 'created_at', ...selectedTable.columns.map((c) => c.name)].map((c) => (
                      <label key={c} className="flex items-center gap-1 text-xs text-zinc-300">
                        <input
                          type="checkbox"
                          checked={idxCols.includes(c)}
                          onChange={(e) =>
                            setIdxCols(e.target.checked ? [...idxCols, c] : idxCols.filter((x) => x !== c))
                          }
                        />
                        <span className="font-mono">{c}</span>
                      </label>
                    ))}
                  </div>
                </div>
                <div>
                  <label className={labelCls} htmlFor="idx-method">Method</label>
                  <Select id="idx-method" value={idxMethod} onChange={(e) => setIdxMethod(e.target.value as 'btree' | 'hash' | 'gin')}>
                    <option value="btree">btree</option>
                    <option value="hash">hash</option>
                    <option value="gin">gin</option>
                  </Select>
                </div>
                <label className="flex items-center gap-2 pb-2 text-sm text-zinc-300">
                  <input type="checkbox" checked={idxUnique} onChange={(e) => setIdxUnique(e.target.checked)} />
                  Unique
                </label>
                <Button type="submit" disabled={creatingIdx || idxCols.length === 0}>
                  {creatingIdx ? 'Creating…' : 'Create index'}
                </Button>
              </form>
            </Card>

            <Card>
              <h2 className="mb-3 text-sm font-semibold text-zinc-100">Triggers</h2>
              <p className="mb-3 text-xs leading-relaxed text-zinc-500">
                A trigger runs a database function (returning{' '}
                <code className="font-mono">trigger</code> — create one on the Database
                Functions page) when rows change. The built-in realtime trigger (
                <code className="font-mono">fb_notify_*</code>) is hidden here.
              </p>
              <ErrorBox error={triggersError} />
              {triggers.length === 0 ? (
                <p className="mb-3 text-sm text-zinc-400">No triggers on this table.</p>
              ) : (
                <ul className="mb-3 space-y-1">
                  {triggers.map((t) => (
                    <li key={t.name} className="flex items-center justify-between gap-2 rounded-md border border-zinc-800 px-3 py-2 text-sm">
                      <span className="font-mono text-xs text-zinc-200">
                        {t.name} · {t.timing} {t.events.join(' OR ')} → {t.function_name}()
                      </span>
                      <Button variant="danger" onClick={() => dropTrigger(t.name)}>Drop</Button>
                    </li>
                  ))}
                </ul>
              )}
              <form onSubmit={createTrigger} className="flex flex-wrap items-end gap-2">
                <div>
                  <label className={labelCls} htmlFor="trg-name">Trigger name</label>
                  <Input id="trg-name" value={trgName} onChange={(e) => setTrgName(e.target.value)} placeholder="trg_log_insert" />
                </div>
                <div>
                  <label className={labelCls} htmlFor="trg-timing">Timing</label>
                  <Select id="trg-timing" value={trgTiming} onChange={(e) => setTrgTiming(e.target.value as 'BEFORE' | 'AFTER')}>
                    <option value="AFTER">AFTER</option>
                    <option value="BEFORE">BEFORE</option>
                  </Select>
                </div>
                <div>
                  <span className={labelCls}>Events</span>
                  <div className="flex gap-3 pt-1">
                    {['INSERT', 'UPDATE', 'DELETE'].map((ev) => (
                      <label key={ev} className="flex items-center gap-1 text-xs text-zinc-300">
                        <input
                          type="checkbox"
                          checked={trgEvents.includes(ev)}
                          onChange={(e) =>
                            setTrgEvents(e.target.checked ? [...trgEvents, ev] : trgEvents.filter((x) => x !== ev))
                          }
                        />
                        {ev}
                      </label>
                    ))}
                  </div>
                </div>
                <div>
                  <label className={labelCls} htmlFor="trg-function">Function</label>
                  <Select id="trg-function" value={trgFunction} onChange={(e) => setTrgFunction(e.target.value)}>
                    <option value="">— trigger function —</option>
                    {rpcFunctions
                      .filter((f) => f.returns === 'trigger')
                      .map((f) => (
                        <option key={f.name} value={f.name}>{f.name}()</option>
                      ))}
                  </Select>
                </div>
                <Button type="submit" disabled={creatingTrg || !trgName.trim() || !trgFunction || trgEvents.length === 0}>
                  {creatingTrg ? 'Creating…' : 'Create trigger'}
                </Button>
              </form>
              {rpcFunctions.filter((f) => f.returns === 'trigger').length === 0 && (
                <p className="mt-2 text-xs text-zinc-500">
                  No trigger functions exist yet — create one (returns{' '}
                  <code className="font-mono">trigger</code>) on the Database Functions page.
                </p>
              )}
            </Card>

            <Card>
              <h2 className="mb-3 text-sm font-semibold text-zinc-100">Column privileges</h2>
              <p className="mb-3 text-xs leading-relaxed text-zinc-500">
                Per-column read/write grants for <code className="font-mono">anon</code> and{' '}
                <code className="font-mono">authenticated</code>. No entry means full access. A
                denied read strips the column from SELECT results for that role; a denied
                write rejects inserts/updates that include the column with a 400 naming it.
                The project API key and console JWT always bypass these.
              </p>
              <ErrorBox error={colPrivsError} />
              {colPrivs.length === 0 ? (
                <p className="mb-3 text-sm text-zinc-400">No column restrictions — all columns are open.</p>
              ) : (
                <ul className="mb-3 space-y-1">
                  {colPrivs.map((p) => (
                    <li key={p.id} className="flex items-center justify-between gap-2 rounded-md border border-zinc-800 px-3 py-2 text-sm">
                      <span className="font-mono text-xs text-zinc-200">
                        {p.column_name} · {p.role} · read {p.can_read ? 'allow' : 'deny'} · write {p.can_write ? 'allow' : 'deny'}
                      </span>
                      <Button variant="danger" onClick={() => deleteColPriv(p.id)}>Delete</Button>
                    </li>
                  ))}
                </ul>
              )}
              <form onSubmit={saveColPriv} className="flex flex-wrap items-end gap-2">
                <div>
                  <label className={labelCls} htmlFor="priv-column">Column</label>
                  <Select id="priv-column" value={privColumn} onChange={(e) => setPrivColumn(e.target.value)}>
                    <option value="">— column —</option>
                    {['id', 'created_at', ...selectedTable.columns.map((c) => c.name)].map((c) => (
                      <option key={c} value={c}>{c}</option>
                    ))}
                  </Select>
                </div>
                <div>
                  <label className={labelCls} htmlFor="priv-role">Role</label>
                  <Select id="priv-role" value={privRole} onChange={(e) => setPrivRole(e.target.value as 'anon' | 'authenticated')}>
                    <option value="anon">anon</option>
                    <option value="authenticated">authenticated</option>
                  </Select>
                </div>
                <label className="flex items-center gap-2 pb-2 text-sm text-zinc-300">
                  <input type="checkbox" checked={privCanRead} onChange={(e) => setPrivCanRead(e.target.checked)} />
                  Can read
                </label>
                <label className="flex items-center gap-2 pb-2 text-sm text-zinc-300">
                  <input type="checkbox" checked={privCanWrite} onChange={(e) => setPrivCanWrite(e.target.checked)} />
                  Can write
                </label>
                <Button type="submit" disabled={savingPriv || !privColumn}>
                  {savingPriv ? 'Saving…' : 'Save privilege'}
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
                      // Long values need room: a code editor instead of a
                      // single-line input, so 100 KB text / JSON fits. JSON
                      // values get JSON highlighting, plain text stays plain.
                      <CodeEditor
                        id={`row-${col.name}`}
                        rows={3}
                        lang={looksLikeJson(rowValues[col.name] ?? '') ? 'json' : 'text'}
                        value={rowValues[col.name] ?? ''}
                        onChange={(v) => setRowValues({ ...rowValues, [col.name]: v })}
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
