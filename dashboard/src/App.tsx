// ForgeBase admin console — multi-page, hash-routed.
// Global pages: Home, Projects, Audit Logs, Settings.
// Project pages (sidebar inside the project): Overview, Table Editor,
// SQL Editor, Authentication, Storage, Edge Functions, Secrets, Realtime,
// API Docs, Project Settings. Every page talks to the real backend API;
// there is no mock data anywhere in this console.

import { useState } from 'react';
import Login from './pages/Login';
import Home from './pages/Home';
import Projects from './pages/Projects';
import AuditLogs from './pages/AuditLogs';
import Settings from './pages/Settings';
import Organizations from './pages/Organizations';
import ProjectLayout from './pages/project/ProjectLayout';
import ProjectOverview from './pages/project/ProjectOverview';
import TablesTab from './pages/project/TablesTab';
import SqlTab from './pages/project/SqlTab';
import AuthTab from './pages/project/AuthTab';
import StorageTab from './pages/project/StorageTab';
import FunctionsTab from './pages/project/FunctionsTab';
import SecretsPage from './pages/project/SecretsPage';
import RealtimePage from './pages/project/RealtimePage';
import ApiDocsTab from './pages/project/ApiDocsTab';
import ProjectSettings from './pages/project/ProjectSettings';
import WebhooksPage from './pages/project/WebhooksPage';
import RpcPage from './pages/project/RpcPage';
import GraphqlPage from './pages/project/GraphqlPage';
import SchemaPage from './pages/project/SchemaPage';
import ExtensionsPage from './pages/project/ExtensionsPage';
import RolesPage from './pages/project/RolesPage';
import UsagePage from './pages/project/UsagePage';
import AdvisorsPage from './pages/project/AdvisorsPage';
import BackupsPage from './pages/project/BackupsPage';
import LogsPage from './pages/project/LogsPage';
import { Shell } from './components/layout';
import { clearAdminSession, getAdminToken } from './lib/api';
import { useHashRoute } from './lib/router';

export default function App() {
  const [authed, setAuthed] = useState<boolean>(() => getAdminToken() !== null);
  const route = useHashRoute();

  function logout() {
    clearAdminSession();
    setAuthed(false);
    window.location.hash = '#/';
  }

  if (!authed) {
    return <Login onLoggedIn={() => setAuthed(true)} />;
  }

  if (route.name === 'project') {
    const page = route.page;
    return (
      <ProjectLayout route={route} page={page} onLogout={logout}>
        {({ project, apiKey, anonKey, onKeysSaved }) => {
          switch (page) {
            case 'overview':
              return <ProjectOverview project={project} apiKey={apiKey} anonKey={anonKey} onKeysSaved={onKeysSaved} />;
            case 'usage':
              return <UsagePage ref={project.ref} />;
            case 'advisors':
              return <AdvisorsPage ref={project.ref} />;
            case 'backups':
              return <BackupsPage ref={project.ref} />;
            case 'tables':
              return <TablesTab ref={project.ref} apiKey={apiKey} />;
            case 'sql':
              return <SqlTab ref={project.ref} />;
            case 'auth':
              return <AuthTab ref={project.ref} />;
            case 'storage':
              return <StorageTab ref={project.ref} apiKey={apiKey} />;
            case 'functions':
              return <FunctionsTab ref={project.ref} apiKey={apiKey} />;
            case 'secrets':
              return <SecretsPage project={project} apiKey={apiKey} anonKey={anonKey} onKeysSaved={onKeysSaved} />;
            case 'realtime':
              return <RealtimePage project={project} apiKey={apiKey} anonKey={anonKey} onKeysSaved={onKeysSaved} />;
            case 'api':
              return (
                <ApiDocsTab
                  project={project}
                  apiKey={apiKey}
                  anonKey={anonKey}
                  onKeysSaved={onKeysSaved}
                />
              );
            case 'settings':
              return <ProjectSettings project={project} apiKey={apiKey} anonKey={anonKey} onKeysSaved={onKeysSaved} />;
            case 'logs':
              return <LogsPage ref={project.ref} />;
            case 'webhooks':
              return <WebhooksPage ref={project.ref} />;
            case 'rpc':
              return <RpcPage ref={project.ref} apiKey={apiKey} />;
            case 'graphql':
              return <GraphqlPage ref={project.ref} apiKey={apiKey} />;
            case 'schema':
              return <SchemaPage ref={project.ref} />;
            case 'extensions':
              return <ExtensionsPage />;
            case 'roles':
              return <RolesPage />;
          }
        }}
      </ProjectLayout>
    );
  }

  switch (route.name) {
    case 'projects':
      return (
        <Shell route={route} title="Projects" subtitle="Each project gets its own Postgres schema, API key and anon key." onLogout={logout}>
          <Projects />
        </Shell>
      );
    case 'organizations':
      return (
        <Shell route={route} title="Organizations" subtitle="Share projects with other admins, with roles." onLogout={logout}>
          <Organizations />
        </Shell>
      );
    case 'audit':
      return (
        <Shell route={route} title="Audit Logs" subtitle="Every admin write, newest first." onLogout={logout}>
          <AuditLogs />
        </Shell>
      );
    case 'settings':
      return (
        <Shell route={route} title="Settings" subtitle="Admin account, server health and environment." onLogout={logout}>
          <Settings />
        </Shell>
      );
    case 'home':
    default:
      return (
        <Shell route={route} title="Home" subtitle="Your ForgeBase instance at a glance." onLogout={logout}>
          <Home />
        </Shell>
      );
  }
}
