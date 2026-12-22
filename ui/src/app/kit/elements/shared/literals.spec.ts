import { literalParts } from './literals';

describe('literals', () => {
  it('sets the named literals in code, longest first, whole words only', () => {
    expect(literalParts('sql_query reads dev-db, not dev-db2', ['dev-db', 'sql_query'])).toEqual([
      { text: 'sql_query', code: true },
      { text: ' reads ', code: false },
      { text: 'dev-db', code: true },
      { text: ', not dev-db2', code: false },
    ]);
  });
});
