/**
 * Lab grouping — single source of truth (Engine 1 search/filter + Engine 2).
 *
 * The Excel register spells locations inconsistently ("Lab-2", "LAB4",
 * "Lab5- Server", "Computing Lab1", staff names ...). Assets added from the UI
 * use the canonical names ("Lab 2", "C-Lab 1"). Previously the filter and the
 * lab cards used different hand-written patterns, so a PC added to "Lab 2"
 * from the UI vanished from the Lab 2 filter, and one added to "C-Lab 1" was
 * counted under Lab 1.
 *
 * We normalise the location (lower-case, strip spaces/hyphens) and test the
 * most specific patterns first (C-Lab before Lab).
 */

const LAB_GROUPS = ['Lab 1', 'Lab 2', 'Lab 3', 'Lab 4', 'Lab 5', 'Lab 7', 'C-Lab 1', 'C-Lab 2'];

// Staff systems physically housed in a lab (from the official register)
const LAB7_STAFF = `('Mr. Ashok Chikaraddi', 'Mr. Pradeep Shet', 'Ms. Neha Panchal', 'Ms. Shrusti Gunjal')`;
const CLAB2_STAFF = `('Ms. Salma M B')`;

function labGroupSql(col = 'location') {
  const norm = `regexp_replace(lower(COALESCE(${col}, '')), '[^a-z0-9]', '', 'g')`;
  return `(CASE
    WHEN ${norm} LIKE '%computing%' OR ${norm} LIKE 'clab1%'               THEN 'C-Lab 1'
    WHEN ${norm} LIKE 'clab2%' OR ${col} IN ${CLAB2_STAFF}                  THEN 'C-Lab 2'
    WHEN ${norm} LIKE 'lab1%'                                               THEN 'Lab 1'
    WHEN ${norm} LIKE 'lab2%' OR ${norm} LIKE 'clh%'                        THEN 'Lab 2'
    WHEN ${norm} LIKE 'lab3%'                                               THEN 'Lab 3'
    WHEN ${norm} LIKE 'lab4%'                                               THEN 'Lab 4'
    WHEN ${norm} LIKE 'lab5%'                                               THEN 'Lab 5'
    WHEN ${norm} LIKE 'lab7%' OR ${col} IN ${LAB7_STAFF}                    THEN 'Lab 7'
    ELSE 'Other'
  END)`;
}

module.exports = {
  LAB_GROUPS,
  labGroupSql,
  LAB_GROUP_SQL: labGroupSql('location')
};
