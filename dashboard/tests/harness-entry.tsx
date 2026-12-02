import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { CodeEditor } from '../src/components/ui';
import '../src/index.css';

// Harness mandiri untuk regresi CodeEditor: me-render satu editor kosong
// (rows=6, lang=sql) supaya skrip CDP bisa mengetik nyata tanpa login /
// proyek / backend. Dilayani Vite dev server di /tests/harness.html.
function Harness() {
  const [value, setValue] = useState('');
  return (
    <div style={{ background: '#09090b', minHeight: '100vh' }}>
      <CodeEditor id="regression-editor" rows={6} lang="sql" value={value} onChange={setValue} />
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Harness />
  </StrictMode>,
);
