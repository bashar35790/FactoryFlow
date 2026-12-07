import { getApiBaseUrl } from "@/lib/api";

export default function HomePage() {
  const apiUrl = getApiBaseUrl();

  return (
    <main className="console-shell">
      <header className="console-header">
        <div>
          <h1>FactoryFlow Operator Console</h1>
          <p className="muted">
            Factory Floor Traffic &amp; Bay Interlock System
          </p>
        </div>
        <span className="muted">Backend API: {apiUrl}</span>
      </header>
      <section className="console-panel">
        <p>
          Frontend workspace initialized. Live intersection view, simulation
          controls, and audit history will be mounted here in Steps 17–19.
        </p>
      </section>
    </main>
  );
}
