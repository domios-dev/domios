export interface MessageLookupRow { msg: { id: string; sourceMessageId?: string } }
export interface MessagePartLookup<Row> {
  update(rows: readonly Row[]): void;
  rowFor(id: string): Row | undefined;
  groupFor(id: string): { row: Row; members: readonly Row[] } | undefined;
  membersFor(row: Row): readonly Row[];
}

export function createMessagePartLookup<Row extends MessageLookupRow>(membersOf: (row: Row) => readonly Row[] = row => [row]): MessagePartLookup<Row> {
  const membersByOwner = new Map<Row, readonly Row[]>();
  const identities = new Map<string, Map<Row, Row>>();
  const groups = new Map<string, { row: Row; members: readonly Row[] }>();
  let ranks = new Map<Row, number>();
  const keys = (row: Row) => row.msg.sourceMessageId ? [row.msg.id, row.msg.sourceMessageId] : [row.msg.id];
  return {
    update(rows) {
      ranks = new Map(rows.map((row, index) => [row, index]));
      for (const [owner, members] of membersByOwner) {
        if (ranks.has(owner)) continue;
        for (const member of members) for (const id of keys(member)) {
          const owners = identities.get(id);
          owners?.delete(owner);
          if (owners?.size === 0) identities.delete(id);
        }
        if (groups.get(owner.msg.id)?.row === owner) groups.delete(owner.msg.id);
        membersByOwner.delete(owner);
      }
      for (const owner of rows) {
        if (membersByOwner.has(owner)) continue;
        const members = membersOf(owner);
        membersByOwner.set(owner, members);
        if (members.length > 1) groups.set(owner.msg.id, { row: owner, members });
        for (const member of members) for (const id of keys(member)) {
          let owners = identities.get(id);
          if (!owners) { owners = new Map(); identities.set(id, owners); }
          if (!owners.has(owner)) owners.set(owner, member);
        }
      }
    },
    rowFor(id) {
      const owners = identities.get(id);
      if (!owners) return undefined;
      let first: Row | undefined;
      let earliest = Infinity;
      for (const [owner, member] of owners) {
        const rank = ranks.get(owner) ?? Infinity;
        if (rank < earliest) { earliest = rank; first = member; }
      }
      return first;
    },
    groupFor: id => groups.get(id),
    membersFor: row => membersByOwner.get(row) ?? [],
  };
}
