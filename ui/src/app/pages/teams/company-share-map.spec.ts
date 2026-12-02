import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { EndpointsApi } from '../../core/api/endpoints.api';
import { PeerPath, ReceivedShare, Share, TeamsApi } from '../../core/api/teams.api';
import { TimeService } from '../../core/time/time.service';
import { provideKitIcons } from '../../kit/icons';
import { CompanyShareMap } from './company-share-map';

describe('Company endpoint connection map', () => {
  const now = signal(Date.parse('2026-11-01T00:00:00Z'));
  const future = '2026-12-01T00:00:00Z';
  const me = 'alex@example.org';
  const primary = 'priya@example.org';
  const backup = 'sam@example.org';
  const paths = vi.fn<() => Promise<PeerPath[]>>();
  const path = (grant: string, role: PeerPath['role'], transport: PeerPath['path']): PeerPath =>
    ({ grant, role, path: transport, since: '2026-10-31T00:00:00Z' });
  const incoming = (host: string, device: string, state: string): ReceivedShare => ({
    id: device, grant: device, share: 'source-' + device, org: 'company', mode: 'remote',
    title: 'Report service', env: 'stage', host, hostName: null, hostDevice: device, state,
    assignment: { root: 'reports', revision: 3, audience: { kind: 'organization', addresses: [], teams: [] },
      participants: [{ address: primary, role: 'host' }, { address: backup, role: 'host' }, { address: me, role: 'client' }] },
    services: ['reports-db', 'orders', 'billing', 'logs'], endpoints: ['reports'], connection: state === 'added' ? 'reports' : null,
    expiresAt: future, external: false, connected: true, reason: null, securityCode: null, approvals: null,
    access: null, at: null, endedAt: null,
  });
  let fixture: ComponentFixture<CompanyShareMap>;
  let root: HTMLElement;
  beforeEach(() => {
    now.set(Date.parse('2026-11-01T00:00:00Z'));
    paths.mockReset().mockResolvedValue([]);
    TestBed.configureTestingModule({ providers: [provideKitIcons(), provideRouter([]),
      { provide: TeamsApi, useValue: { peerPaths: paths } }, { provide: TimeService, useValue: { now } },
      { provide: EndpointsApi, useValue: { get: async () => ({ connections: [{ name: 'reports-db', type: 'postgres' }] }) } },
    ] });
    fixture = TestBed.createComponent(CompanyShareMap);
    fixture.componentRef.setInput('company', { id: 'company', name: 'Company', members: [], invitations: [] });
    fixture.componentRef.setInput('localName', me);
    root = fixture.nativeElement;
  });
  afterEach(() => { fixture.destroy(); vi.restoreAllMocks(); });
  async function settle(): Promise<void> { fixture.detectChanges(); await fixture.whenStable(); fixture.detectChanges(); }

  it('requires current sessions on matching grants, distinct machines and the same assignment before showing failover', async () => {
    const active = incoming(primary, 'device-a', 'added');
    const standby = incoming(backup, 'device-b', 'standby');
    paths.mockResolvedValue([path(active.id, 'recipient', 'relay'), path(standby.id, 'host', 'direct')]);
    fixture.componentRef.setInput('received', [active, standby]);
    await settle();
    expect(root.querySelectorAll('[data-map-client]')).toHaveLength(1);
    expect(root.textContent).toContain('TURN relay');
    expect(root.textContent).not.toContain('Failover ready');
    paths.mockResolvedValue([path(active.id, 'recipient', 'relay'), path(standby.id, 'recipient', 'direct')]);
    fixture.componentRef.setInput('received', [active, { ...standby, assignment: { ...standby.assignment!, revision: 2 } }]);
    await settle();
    expect(root.textContent).not.toContain('Failover ready');
    fixture.componentRef.setInput('received', [active, standby]);
    await settle();
    expect(root.textContent).toContain('Failover ready');
    paths.mockRejectedValue(new Error('unavailable'));
    root.querySelector<HTMLButtonElement>('button')!.click(); await settle();
    expect(root.textContent).not.toContain('Failover ready');
    expect(root.textContent).not.toContain('TURN relay');
    expect(root.textContent).toContain('session unknown');
  });

  it('highlights the wire to the serving host and keeps the standby and service routes distinct', async () => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.matches('svg.gw-setup-map__network-wires')) return new DOMRect(0, 0, 600, 500);
      if (this.hasAttribute('data-map-host')) return new DOMRect(200, this.getAttribute('data-key') === 'device-a' ? 50 : 150, 100, 40);
      if (this.hasAttribute('data-map-service')) return new DOMRect(400, 60, 100, 40);
      return new DOMRect(0, 60, 100, 40);
    });
    const active = incoming(primary, 'device-a', 'added');
    const standby = incoming(backup, 'device-b', 'standby');
    paths.mockResolvedValue([path(active.id, 'recipient', 'direct'), path(standby.id, 'recipient', 'relay')]);
    fixture.componentRef.setInput('received', [active, standby]);
    await settle();
    const wires = root.querySelectorAll('.gw-setup-map__network-path');
    expect(wires).toHaveLength(8);
    expect([...wires].filter(w => w.getAttribute('data-active') === 'true').map(w => w.getAttribute('d')))
      .toEqual(['M 100 80 C 150 80, 150 70, 200 70']);
  });

  it('shows service cards once, expands and resets the list for the next selected share', async () => {
    fixture.componentRef.setInput('received', [incoming(primary, 'device-a', 'added'), incoming(backup, 'device-b', 'standby')]);
    await settle();
    expect(root.querySelectorAll('[data-map-service]')).toHaveLength(3);
    const more = root.querySelector<HTMLButtonElement>('[aria-controls="share-map-service-list"]')!;
    more.click(); await settle();
    expect(more.getAttribute('aria-expanded')).toBe('true');
    expect(root.querySelectorAll('[data-map-service]')).toHaveLength(4);
    fixture.componentRef.setInput('received', [incoming(backup, 'other-share', 'ready')]);
    await settle();
    expect(root.querySelectorAll('[data-map-service]')).toHaveLength(3);
  });

  it('counts the assigned host when the endpoint owner shares the credentials but serves no requests', async () => {
    const share = { id: 'reports', org: 'company', title: 'Reports', env: 'dev', state: 'active', mode: 'copy',
      participants: [{ address: me, role: 'client' }, { address: backup, role: 'host' }],
      grants: [{ id: 'copy', email: backup, state: 'live', delivered: true }], services: ['reports-db'] };
    fixture.componentRef.setInput('hosted', share);
    fixture.componentRef.setInput('sources', [share]);
    await settle();
    expect([...root.querySelectorAll('[data-map-host]')].map(h => h.getAttribute('data-key'))).toEqual([backup]);
    expect([...root.querySelectorAll('[data-map-client]')].map(c => c.getAttribute('data-key'))).toEqual([me]);
    expect(root.querySelector('[data-map-service]')?.textContent).toContain('reports-db');
    expect(root.textContent).toContain('No backup host');
  });

  it('removes expired grant observations, including a stale copy of the grant in the directory', async () => {
    const when = '2026-11-01T00:00:10Z';
    const hosted: Share = { id: 'reports', state: 'active', mode: 'remote', endpoint: 'reports', title: 'Reports', env: 'dev',
      org: 'company', team: null, endpointId: 'reports', access: 'anytime', updates: 'confirm', approvals: 'host',
      version: 1, newTools: [], tools: 1, bypass: 0, expiresAt: future, services: ['reports-db'],
      grants: [{ id: 'grant', share: 'reports', email: primary, person: 'Priya', state: 'live', expiresAt: when,
        external: false, windowOpen: false, windowUntil: null, sessions: 1 }] };
    paths.mockResolvedValue([path('grant', 'host', 'direct')]);
    fixture.componentRef.setInput('hosted', hosted);
    fixture.componentRef.setInput('sources', [hosted]);
    fixture.componentRef.setInput('invitations', [{ id: 'invite', share: hosted.id, address: backup, expiresAt: when }]);
    fixture.componentRef.setInput('directory', [{ id: hosted.id, root: hosted.id, source: { email: me, name: 'Alex' },
      participants: [], recipients: [{ address: primary, state: 'granted' }] }]);
    await settle();
    expect(root.textContent).toContain('Direct P2P');
    expect(root.textContent).toContain('Invitation pending');
    expect(root.textContent).toContain('PostgreSQL');
    const policy = { version: 1, modes: { copy: { dev: 'allowed' } }, proxies: { serve: { dev: 'allowed' } } };
    fixture.componentRef.setInput('policy', policy);
    fixture.componentRef.setInput('canAssignHost', true);
    await settle();
    expect(root.querySelector('a')?.getAttribute('href')).toBe('/companies/company/shares/reports#participants');
    fixture.componentRef.setInput('policy', { ...policy, modes: { copy: { dev: 'not-allowed' } } });
    await settle();
    expect(root.textContent).toContain('Original host only');
    expect(root.querySelector('a')).toBeNull();
    now.set(Date.parse(when));
    await settle();
    expect(root.querySelectorAll('[data-map-client]')).toHaveLength(0);
    expect(root.textContent).not.toContain('Active host');
  });
});
