import { provideLucideIcons, type LucideIconData } from '@lucide/angular';
import { KIT_ICONS } from '../kit/icons.generated';

/**
 * The icons that the kit's set does not have, as plain data of the Lucide package. An icon class
 * brings its own template along and adds ten times as much to the bundle.
 */
export const WORKSPACE_ICONS: readonly LucideIconData[] = [
  {
    name: 'bold',
    size: 24,
    node: [
      [
        'path',
        {
          d: 'M6 12h9a4 4 0 0 1 0 8H7a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h7a4 4 0 0 1 0 8',
          key: 'mg9rjx',
        },
      ],
    ],
  },
  {
    name: 'calendar-days',
    size: 24,
    node: [
      ['path', { d: 'M8 2v3', key: '1ioesn' }],
      ['path', { d: 'M16 2v3', key: 'otl347' }],
      ['rect', { x: '3', y: '3', width: '18', height: '18', rx: '2', key: 'h1oib' }],
      ['path', { d: 'M3 9h18', key: '1pudct' }],
      ['path', { d: 'M8 13h.01', key: '1sbv64' }],
      ['path', { d: 'M12 13h.01', key: 'y0uutt' }],
      ['path', { d: 'M16 13h.01', key: 'wip0gl' }],
      ['path', { d: 'M8 17h.01', key: 'p3bg7i' }],
      ['path', { d: 'M12 17h.01', key: 'p32p05' }],
      ['path', { d: 'M16 17h.01', key: 'ql8jdd' }],
    ],
  },
  {
    name: 'chart-no-axes-column',
    size: 24,
    node: [
      ['path', { d: 'M5 21v-6', key: '1hz6c0' }],
      ['path', { d: 'M12 21V3', key: '1lcnhd' }],
      ['path', { d: 'M19 21V9', key: 'unv183' }],
    ],
    aliases: ['bar-chart-2'],
  },
  {
    name: 'chevrons-down-up',
    size: 24,
    node: [
      ['path', { d: 'm7 20 5-5 5 5', key: '13a0gw' }],
      ['path', { d: 'm7 4 5 5 5-5', key: '1kwcof' }],
    ],
  },
  { name: 'circle', size: 24, node: [['circle', { cx: '12', cy: '12', r: '10', key: '1mglay' }]] },
  {
    name: 'cloud-off',
    size: 24,
    node: [
      [
        'path',
        { d: 'M10.94 5.274A7 7 0 0 1 15.71 10h1.79a4.5 4.5 0 0 1 4.222 6.057', key: '1uxyv8' },
      ],
      ['path', { d: 'M18.796 18.81A4.5 4.5 0 0 1 17.5 19H9A7 7 0 0 1 5.79 5.78', key: '99tcn7' }],
      ['path', { d: 'm2 2 20 20', key: '1ooewy' }],
    ],
  },
  {
    name: 'code',
    size: 24,
    node: [
      ['path', { d: 'm16 18 6-6-6-6', key: 'eg8j8' }],
      ['path', { d: 'm8 6-6 6 6 6', key: 'ppft3o' }],
    ],
  },
  {
    name: 'cookie',
    size: 24,
    node: [
      ['path', { d: 'M11 17h.01', key: 'dukryu' }],
      [
        'path',
        {
          d: 'M11.496 2c.324-.016.558.292.529.615a4 4 0 004.235 4.368.713.713 0 01.758.757 4 4 0 004.366 4.237c.323-.03.63.204.614.527a10 10 0 01-2.915 6.566A1 1 0 114.93 4.918 10 10 0 0111.496 2',
          key: '1x76et',
        },
      ],
      ['path', { d: 'M12 12h.01', key: '1mp3jc' }],
      ['path', { d: 'M16 16h.01', key: '1f9h7w' }],
      ['path', { d: 'M16 3h.01', key: 'll0zb8' }],
      ['path', { d: 'M21 4h.01', key: 'uw58yv' }],
      ['path', { d: 'M21 8h.01', key: '17axm7' }],
      ['path', { d: 'M7 14h.01', key: '1qa3f1' }],
      ['path', { d: 'M9 8h.01', key: '1jwowd' }],
    ],
  },
  {
    name: 'corner-down-right',
    size: 24,
    node: [
      ['path', { d: 'm15 10 5 5-5 5', key: 'qqa56n' }],
      ['path', { d: 'M4 4v7a4 4 0 0 0 4 4h12', key: 'z08zvw' }],
    ],
  },
  {
    name: 'file',
    size: 24,
    node: [
      [
        'path',
        {
          d: 'M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z',
          key: '1oefj6',
        },
      ],
      ['path', { d: 'M14 2v5a1 1 0 0 0 1 1h5', key: 'wfsgrz' }],
    ],
  },
  {
    name: 'folder-pen',
    size: 24,
    node: [
      [
        'path',
        {
          d: 'M2 11.5V5a2 2 0 0 1 2-2h3.9c.7 0 1.3.3 1.7.9l.8 1.2c.4.6 1 .9 1.7.9H20a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-9.5',
          key: 'a8xqs0',
        },
      ],
      [
        'path',
        {
          d: 'M11.378 13.626a1 1 0 1 0-3.004-3.004l-5.01 5.012a2 2 0 0 0-.506.854l-.837 2.87a.5.5 0 0 0 .62.62l2.87-.837a2 2 0 0 0 .854-.506z',
          key: '1saktj',
        },
      ],
    ],
    aliases: ['folder-edit'],
  },
  {
    name: 'folders',
    size: 24,
    node: [
      [
        'path',
        {
          d: 'M20 5a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h2.5a1.5 1.5 0 0 1 1.2.6l.6.8a1.5 1.5 0 0 0 1.2.6z',
          key: 'a4852j',
        },
      ],
      [
        'path',
        { d: 'M3 8.268a2 2 0 0 0-1 1.738V19a2 2 0 0 0 2 2h11a2 2 0 0 0 1.732-1', key: 'yxbcw3' },
      ],
    ],
  },
  {
    name: 'git-compare',
    size: 24,
    node: [
      ['circle', { cx: '18', cy: '18', r: '3', key: '1xkwt0' }],
      ['circle', { cx: '6', cy: '6', r: '3', key: '1lh9wr' }],
      ['path', { d: 'M13 6h3a2 2 0 0 1 2 2v7', key: '1yeb86' }],
      ['path', { d: 'M11 18H8a2 2 0 0 1-2-2V9', key: '19pyzm' }],
    ],
  },
  {
    name: 'git-fork',
    size: 24,
    node: [
      ['circle', { cx: '12', cy: '18', r: '3', key: '1mpf1b' }],
      ['circle', { cx: '6', cy: '6', r: '3', key: '1lh9wr' }],
      ['circle', { cx: '18', cy: '6', r: '3', key: '1h7g24' }],
      ['path', { d: 'M18 9v2c0 .6-.4 1-1 1H7c-.6 0-1-.4-1-1V9', key: '1uq4wg' }],
      ['path', { d: 'M12 12v3', key: '158kv8' }],
    ],
  },
  {
    name: 'git-pull-request-closed',
    size: 24,
    node: [
      ['path', { d: 'm15.5 3.5 5 5', key: '1kmx7t' }],
      ['path', { d: 'm15.5 8.5 5-5', key: 'saftza' }],
      ['path', { d: 'M18 11.62V15', key: '1greaj' }],
      ['path', { d: 'M6 9v12', key: '1sc30k' }],
      ['circle', { cx: '18', cy: '18', r: '3', key: '1xkwt0' }],
      ['circle', { cx: '6', cy: '6', r: '3', key: '1lh9wr' }],
    ],
  },
  {
    name: 'git-pull-request-draft',
    size: 24,
    node: [
      ['circle', { cx: '18', cy: '18', r: '3', key: '1xkwt0' }],
      ['circle', { cx: '6', cy: '6', r: '3', key: '1lh9wr' }],
      ['path', { d: 'M18 6V5', key: '1oao2s' }],
      ['path', { d: 'M18 11v-1', key: '11c8tz' }],
      ['line', { x1: '6', x2: '6', y1: '9', y2: '21', key: 'rroup' }],
    ],
  },
  {
    name: 'heading-3',
    size: 24,
    node: [
      ['path', { d: 'M4 12h8', key: '17cfdx' }],
      ['path', { d: 'M4 18V6', key: '1rz3zl' }],
      ['path', { d: 'M12 18V6', key: 'zqpxq5' }],
      ['path', { d: 'M17.5 10.5c1.7-1 3.5 0 3.5 1.5a2 2 0 0 1-2 2', key: '68ncm8' }],
      ['path', { d: 'M17 17.5c2 1.5 4 .3 4-1.5a2 2 0 0 0-2-2', key: '1ejuhz' }],
    ],
  },
  {
    name: 'image',
    size: 24,
    node: [
      ['rect', { width: '18', height: '18', x: '3', y: '3', rx: '2', ry: '2', key: '1m3agn' }],
      ['circle', { cx: '9', cy: '9', r: '2', key: 'af1f0g' }],
      ['path', { d: 'm21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21', key: '1xmnt7' }],
    ],
  },
  {
    name: 'import',
    size: 24,
    node: [
      ['path', { d: 'M12 3v12', key: '1x0j5s' }],
      ['path', { d: 'm8 11 4 4 4-4', key: '1dohi6' }],
      [
        'path',
        {
          d: 'M8 5H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-4',
          key: '1ywtjm',
        },
      ],
    ],
  },
  {
    name: 'italic',
    size: 24,
    node: [
      ['line', { x1: '19', x2: '10', y1: '4', y2: '4', key: '15jd3p' }],
      ['line', { x1: '14', x2: '5', y1: '20', y2: '20', key: 'bu0au3' }],
      ['line', { x1: '15', x2: '9', y1: '4', y2: '20', key: 'uljnxc' }],
    ],
  },
  {
    name: 'link-2',
    size: 24,
    node: [
      ['path', { d: 'M9 17H7A5 5 0 0 1 7 7h2', key: '8i5ue5' }],
      ['path', { d: 'M15 7h2a5 5 0 1 1 0 10h-2', key: '1b9ql8' }],
      ['line', { x1: '8', x2: '16', y1: '12', y2: '12', key: '1jonct' }],
    ],
  },
  {
    name: 'list-ordered',
    size: 24,
    node: [
      ['path', { d: 'M11 5h10', key: '1cz7ny' }],
      ['path', { d: 'M11 12h10', key: '1438ji' }],
      ['path', { d: 'M11 19h10', key: '11t30w' }],
      ['path', { d: 'M4 4h1v5', key: '10yrso' }],
      ['path', { d: 'M4 9h2', key: 'r1h2o0' }],
      ['path', { d: 'M6.5 20H3.4c0-1 2.6-1.925 2.6-3.5a1.5 1.5 0 0 0-2.6-1.02', key: 'xtkcd5' }],
    ],
  },
  {
    name: 'loader',
    size: 24,
    node: [
      ['path', { d: 'M12 2v4', key: '3427ic' }],
      ['path', { d: 'm16.2 7.8 2.9-2.9', key: 'r700ao' }],
      ['path', { d: 'M18 12h4', key: 'wj9ykh' }],
      ['path', { d: 'm16.2 16.2 2.9 2.9', key: '1bxg5t' }],
      ['path', { d: 'M12 18v4', key: 'jadmvz' }],
      ['path', { d: 'm4.9 19.1 2.9-2.9', key: 'bwix9q' }],
      ['path', { d: 'M2 12h4', key: 'j09sii' }],
      ['path', { d: 'm4.9 4.9 2.9 2.9', key: 'giyufr' }],
    ],
  },
  {
    name: 'maximize-2',
    size: 24,
    node: [
      ['path', { d: 'M15 3h6v6', key: '1q9fwt' }],
      ['path', { d: 'm21 3-7 7', key: '1l2asr' }],
      ['path', { d: 'm3 21 7-7', key: 'tjx5ai' }],
      ['path', { d: 'M9 21H3v-6', key: 'wtvkvv' }],
    ],
  },
  {
    name: 'minimize-2',
    size: 24,
    node: [
      ['path', { d: 'm14 10 7-7', key: 'oa77jy' }],
      ['path', { d: 'M20 10h-6V4', key: 'mjg0md' }],
      ['path', { d: 'm3 21 7-7', key: 'tjx5ai' }],
      ['path', { d: 'M4 14h6v6', key: 'rmj7iw' }],
    ],
  },
  {
    name: 'mouse-pointer-2',
    size: 24,
    node: [
      [
        'path',
        {
          d: 'M4.037 4.688a.495.495 0 0 1 .651-.651l16 6.5a.5.5 0 0 1-.063.947l-6.124 1.58a2 2 0 0 0-1.438 1.435l-1.579 6.126a.5.5 0 0 1-.947.063z',
          key: 'edeuup',
        },
      ],
    ],
  },
  {
    name: 'square-dashed-mouse-pointer',
    size: 24,
    node: [
      [
        'path',
        {
          d: 'M12.034 12.681a.498.498 0 0 1 .647-.647l9 3.5a.5.5 0 0 1-.033.943l-3.444 1.068a1 1 0 0 0-.66.66l-1.067 3.443a.5.5 0 0 1-.943.033z',
          key: 'xwnzip',
        },
      ],
      ['path', { d: 'M5 3a2 2 0 0 0-2 2', key: 'y57alp' }],
      ['path', { d: 'M19 3a2 2 0 0 1 2 2', key: '18rm91' }],
      ['path', { d: 'M5 21a2 2 0 0 1-2-2', key: 'sbafld' }],
      ['path', { d: 'M9 3h1', key: '1yesri' }],
      ['path', { d: 'M9 21h2', key: '1qve2z' }],
      ['path', { d: 'M14 3h1', key: '1ec4yj' }],
      ['path', { d: 'M3 9v1', key: '1r0deq' }],
      ['path', { d: 'M21 9v2', key: 'p14lih' }],
      ['path', { d: 'M3 14v1', key: 'vnatye' }],
    ],
    aliases: ['mouse-pointer-square-dashed'],
  },
  {
    name: 'panel-right',
    size: 24,
    node: [
      ['rect', { width: '18', height: '18', x: '3', y: '3', rx: '2', key: 'afitv7' }],
      ['path', { d: 'M15 3v18', key: '14nvp0' }],
    ],
  },
  {
    name: 'panel-right-close',
    size: 24,
    node: [
      ['rect', { width: '18', height: '18', x: '3', y: '3', rx: '2', key: 'afitv7' }],
      ['path', { d: 'M15 3v18', key: '14nvp0' }],
      ['path', { d: 'm8 9 3 3-3 3', key: '12hl5m' }],
    ],
  },
  {
    name: 'panels-top-left',
    size: 24,
    node: [
      ['rect', { width: '18', height: '18', x: '3', y: '3', rx: '2', key: 'afitv7' }],
      ['path', { d: 'M3 9h18', key: '1pudct' }],
      ['path', { d: 'M9 21V9', key: '1oto5p' }],
    ],
    aliases: ['layout'],
  },
  {
    name: 'paperclip',
    size: 24,
    node: [
      [
        'path',
        {
          d: 'm16 6-8.414 8.586a2 2 0 0 0 2.829 2.829l8.414-8.586a4 4 0 1 0-5.657-5.657l-8.379 8.551a6 6 0 1 0 8.485 8.485l8.379-8.551',
          key: '1miecu',
        },
      ],
    ],
  },
  {
    name: 'play',
    size: 24,
    node: [
      [
        'path',
        {
          d: 'M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z',
          key: '10ikf1',
        },
      ],
    ],
  },
  {
    name: 'scan',
    size: 24,
    node: [
      ['path', { d: 'M3 7V5a2 2 0 0 1 2-2h2', key: 'aa7l1z' }],
      ['path', { d: 'M17 3h2a2 2 0 0 1 2 2v2', key: '4qcy5o' }],
      ['path', { d: 'M21 17v2a2 2 0 0 1-2 2h-2', key: '6vwrx8' }],
      ['path', { d: 'M7 21H5a2 2 0 0 1-2-2v-2', key: 'ioqczr' }],
    ],
  },
  {
    name: 'scan-text',
    size: 24,
    node: [
      ['path', { d: 'M3 7V5a2 2 0 0 1 2-2h2', key: 'aa7l1z' }],
      ['path', { d: 'M17 3h2a2 2 0 0 1 2 2v2', key: '4qcy5o' }],
      ['path', { d: 'M21 17v2a2 2 0 0 1-2 2h-2', key: '6vwrx8' }],
      ['path', { d: 'M7 21H5a2 2 0 0 1-2-2v-2', key: 'ioqczr' }],
      ['path', { d: 'M7 8h8', key: '1jbsf9' }],
      ['path', { d: 'M7 12h10', key: 'b7w52i' }],
      ['path', { d: 'M7 16h6', key: '1vyc9m' }],
    ],
  },
  {
    name: 'smartphone',
    size: 24,
    node: [
      ['rect', { width: '14', height: '20', x: '5', y: '2', rx: '2', ry: '2', key: '1yt0o3' }],
      ['path', { d: 'M12 18h.01', key: 'mhygvu' }],
    ],
  },
  {
    name: 'square',
    size: 24,
    node: [['rect', { width: '18', height: '18', x: '3', y: '3', rx: '2', key: 'afitv7' }]],
  },
  {
    name: 'square-pen',
    size: 24,
    node: [
      ['path', { d: 'M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7', key: '1m0v6g' }],
      [
        'path',
        {
          d: 'M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z',
          key: 'ohrbg2',
        },
      ],
    ],
    aliases: ['pen-box', 'edit', 'pen-square'],
  },
  {name: 'strikethrough',"size":24,"node":[["path",{"d":"M16 4H9a3 3 0 0 0-2.83 4","key":"43sutm"}],["path",{"d":"M14 12a4 4 0 0 1 0 8H6","key":"nlfj13"}],["line",{"x1":"4","x2":"20","y1":"12","y2":"12","key":"1e0a9i"}]]},
  {
    name: 'text-quote',
    size: 24,
    node: [
      ['path', { d: 'M17 5H3', key: '1cn7zz' }],
      ['path', { d: 'M21 12H8', key: 'scolzb' }],
      ['path', { d: 'M21 19H8', key: '13qgcb' }],
      ['path', { d: 'M3 12v7', key: '1ri8j3' }],
    ],
  },
  {
    name: 'ticket-plus',
    size: 24,
    node: [
      [
        'path',
        {
          d: 'M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z',
          key: 'qn84l0',
        },
      ],
      ['path', { d: 'M9 12h6', key: '1c52cq' }],
      ['path', { d: 'M12 9v6', key: '199k2o' }],
    ],
  },
  {
    name: 'users',
    size: 24,
    node: [
      ['path', { d: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2', key: '1yyitq' }],
      ['path', { d: 'M16 3.128a4 4 0 0 1 0 7.744', key: '16gr8j' }],
      ['path', { d: 'M22 21v-2a4 4 0 0 0-3-3.87', key: 'kshegd' }],
      ['circle', { cx: '9', cy: '7', r: '4', key: 'nufk8' }],
    ],
  },
];

export const workspaceIcons = () => provideLucideIcons(...KIT_ICONS, ...WORKSPACE_ICONS);
