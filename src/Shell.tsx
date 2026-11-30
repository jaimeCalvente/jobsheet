import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import './shell.css';

export type NavItem = { key: string; label: string; current?: boolean; href?: string; onSelect?: () => void; count?: number };
export type NavGroup = { label: string; aria: string; items: NavItem[] };
export type ShellUser = { name: string; detail: string };

export function DemoStrip({ children }: { children: ReactNode }) {
  return <p className="demo-strip">{children}</p>;
}

export function Brand() {
  return <a className="brand" href="/" aria-label="Jobsheet home"><span className="brand-mark" aria-hidden="true">J</span>Jobsheet</a>;
}

/* App frame shared by the office pages and Quoting: charcoal sidebar on desktop, top bar with a menu on phones. */
export function Shell({ notice, groups, user, onSignOut, signOutDisabled, footer, children }: {
  notice: ReactNode; groups: NavGroup[]; user?: ShellUser; onSignOut?: () => void; signOutDisabled?: boolean;
  footer?: ReactNode; children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const close = () => setOpen(false);
    window.addEventListener('resize', close);
    return () => window.removeEventListener('resize', close);
  }, []);
  return <div className="app">
    <DemoStrip>{notice}</DemoStrip>
    <div className="frame">
      <aside className="side" data-open={open}>
        <div className="side-top">
          <Brand/>
          <button type="button" className="menu-toggle" aria-expanded={open} aria-controls="side-menu" onClick={() => setOpen(!open)}>{open ? 'Close' : 'Menu'}</button>
        </div>
        <div className="side-menu" id="side-menu">
          {groups.filter(group => group.items.length).map(group => <nav key={group.aria} aria-label={group.aria} className="side-nav">
            <p className="side-group">{group.label}</p>
            {group.items.map(item => item.href && !item.current
              ? <a key={item.key} href={item.href}>{item.label}{item.count !== undefined && <span className="side-count">{item.count}</span>}</a>
              : <button key={item.key} type="button" aria-current={item.current ? 'page' : undefined} onClick={() => { setOpen(false); item.onSelect?.(); }}>
                {item.label}{item.count !== undefined && <span className="side-count">{item.count}</span>}
              </button>)}
          </nav>)}
          <div className="side-foot">
            {user && <p className="side-user"><strong>{user.name}</strong><span>{user.detail}</span></p>}
            {onSignOut && <button type="button" className="side-signout" disabled={signOutDisabled} onClick={onSignOut}>Sign out</button>}
            {footer}
          </div>
        </div>
      </aside>
      <div className="content">{children}</div>
    </div>
  </div>;
}

/* Hash links between the two React entry points (/ and /quoting) open a specific section. */
export const initialHash = () => location.hash.replace('#', '');
