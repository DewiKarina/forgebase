import { Component, type ReactNode } from 'react';

// ErrorBoundary: penahan terakhir supaya SATU error render di mana pun
// TIDAK membuat seluruh aplikasi hilang (root kosong + background body
// gelap = halaman hitam permanen tanpa bisa diapa-apakan, persis gejala
// video bug editor 2026-12-02). Tanpa boundary, React meng-unmount
// seluruh tree saat render throw; dengan boundary, user melihat kartu
// error + tombol muat ulang, dan bisa pulih tanpa menutup tab.
//
// Menangkap error render / lifecycle (bukan error di event handler —
// itu tidak meng-unmount React). Pesan error ditampilkan apa adanya
// karena ini konsol untuk developer, bukan situs publik.
export class ErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }

  componentDidCatch(error: Error, info: { componentStack: string }) {
    console.error('[forgebase] render error ditangkap ErrorBoundary:', error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <div
          style={{
            minHeight: '100vh',
            background: '#0b0d10',
            color: '#e4e4e7',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 24,
            fontFamily: 'system-ui, sans-serif',
          }}
        >
          <div
            style={{
              maxWidth: 560,
              width: '100%',
              border: '1px solid #3f3f46',
              borderRadius: 8,
              background: '#0a0a0c',
              padding: 24,
            }}
          >
            <h1 style={{ fontSize: 18, fontWeight: 600, margin: '0 0 8px' }}>Terjadi kesalahan</h1>
            <p style={{ fontSize: 14, color: '#a1a1aa', margin: '0 0 12px' }}>
              Halaman tidak bisa ditampilkan. Kesalahan dicatat di konsol browser.
            </p>
            <pre
              style={{
                fontSize: 12,
                color: '#fda4af',
                background: '#18181b',
                borderRadius: 6,
                padding: 12,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                margin: '0 0 16px',
              }}
            >
              {this.state.error.message}
            </pre>
            <button
              type="button"
              onClick={() => window.location.reload()}
              style={{
                background: '#059669',
                color: '#fff',
                border: 'none',
                borderRadius: 6,
                padding: '8px 16px',
                fontSize: 14,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              Muat ulang halaman
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
