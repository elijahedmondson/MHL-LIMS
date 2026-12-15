// Reference definitions for the pilot: work areas, request types, necropsy dictionaries and protocols.
// The dictionaries are reasonable starting values; replace them with Zaphod's own lists during migration.

export const AREAS = [
  { code: 'ENTRY', name: 'Accessioned' }, { code: 'NECRO', name: 'Necropsy' }, { code: 'BLOOD', name: 'Blood' },
  { code: 'TRIMM', name: 'Trim' }, { code: 'EMBED', name: 'Embed' }, { code: 'MICRO', name: 'Microtomy' },
  { code: 'STAIN', name: 'Stain' }, { code: 'SPATL', name: 'Xenium' }, { code: 'IMAGE', name: 'Scan' },
  { code: 'PATHO', name: 'Pathology' }, { code: 'QC-PA', name: 'Complete' },
];
export const AREA_ORDER = AREAS.map((a) => a.code);
export const TERMINAL_AREAS = ['QC-PA'];

// Request types: PHL.exe's 22 active types (fas_sys_table, system PHL, set REQTY; December 2026), with the work areas
// each passes through in PHL.exe's order. PHL.exe's BILLN (billing) and OTHER areas are not work areas here: charges
// have their own queue. 10x Xenium has no PHL.exe type; XENIUM is the LIMS's own.
// lab: every request is MHL's (HP) since the pathology lab stopped making requests (July 2022); PA codes are charged
// on these requests. days: due date. PHL.exe keeps turnaround days (phl_sys_table, TURNA) only for retired types, so
// these are guesses for the lab to correct. plan: [section, charge code, units per MHL number] suggested for an
// estimate. ihc: the request is for stains on material sent in (blocks, fixed tissue or slides), so New request's
// stains step is where the work is chosen; sample: what that material usually is.
const T = (name, phl, areas, days, plan, extra = {}) => ({ name, phl, lab: 'HP', days, areas, plan, ...extra });
const NECRO = ['NECRO', 'HP002001', 1]; const BLOCK3 = ['TRIM_EMBED', 'HP003003', 3]; const BLOCK1 = ['TRIM_EMBED', 'HP003003', 1];
const SEC = (u) => ['MICROTOMY', 'HP004001', u]; const HE = (u) => ['STAIN', 'HP005003', u]; const READ = (u) => ['PATH', 'PA001002', u]; const SCAN20 = (u) => ['IMAGE', 'HP001006', u];
export const REQUEST_TYPES = {
  'NEC-PATH': T('Necropsy, stained slides and pathology', 'Stained Slides From Wets +Path', ['NECRO', 'TRIMM', 'EMBED', 'MICRO', 'STAIN', 'PATHO'], 30, [NECRO, BLOCK3, SEC(3), HE(3), READ(3)]),
  'NEC-HSTAIN': T('Necropsy and stained slides, no pathology', 'Stain Slide Frm Live An -Path', ['NECRO', 'TRIMM', 'EMBED', 'MICRO', 'STAIN'], 21, [NECRO, BLOCK3, SEC(3), HE(3)]),
  'NEC-MCRT': T('Necropsy to unstained slides', 'Unstained Slide fr Live Animal', ['NECRO', 'TRIMM', 'EMBED', 'MICRO'], 14, [NECRO, BLOCK3, SEC(3)]),
  'NEC-BLOCK': T('Necropsy to paraffin blocks', 'Block Only From Live Animals', ['NECRO', 'TRIMM', 'EMBED'], 14, [NECRO, BLOCK3]),
  'NEC-TISSUE': T('Necropsy, tissue harvest only', 'Tissue Harvest ONLY', ['NECRO'], 7, [NECRO]),
  'NEC-MOLEC': T('Necropsy with molecular work and pathology', 'Extract Frm Fresh Tiss Live An', ['NECRO', 'TRIMM', 'EMBED', 'MICRO', 'STAIN', 'IMAGE', 'PATHO'], 30, [NECRO, BLOCK3, SEC(3), HE(3), SCAN20(3), READ(3)]),
  'TRM-PATH': T('Fixed tissue to stained slides, with pathology', 'Stained Slides From Wets +Path', ['TRIMM', 'EMBED', 'MICRO', 'STAIN', 'PATHO'], 21, [BLOCK1, SEC(1), HE(1), READ(1)]),
  'TRM-HSTAIN': T('Fixed tissue to stained slides, no pathology', 'Stained Slides From Wets -Path', ['TRIMM', 'EMBED', 'MICRO', 'STAIN'], 14, [BLOCK1, SEC(1), HE(1)]),
  'TRM-MCRT': T('Fixed tissue to unstained slides', 'Unstained Slide fr Wets', ['TRIMM', 'EMBED', 'MICRO'], 10, [BLOCK1, SEC(1)]),
  'TRM-BLOCK': T('Fixed tissue to paraffin blocks', '"Block Only" From Wets', ['TRIMM', 'EMBED'], 10, [BLOCK1]),
  'TRM-MOLEC': T('Fixed tissue with molecular work and pathology', 'Extraction From Wets', ['TRIMM', 'EMBED', 'MICRO', 'STAIN', 'IMAGE', 'PATHO'], 30, [BLOCK1, SEC(1), HE(1), SCAN20(1), READ(1)]),
  'MCRT-STAIN': T('Stained slides from blocks, no pathology', 'Stained Slides Frm Blocks-Pat', ['MICRO', 'STAIN'], 14, [SEC(1), HE(1)], { ihc: true, sample: 'BLOCK' }),
  'MCRT-PATH': T('Stained slides from blocks, with pathology', 'Stained Slides From Blcks +Pat', ['MICRO', 'STAIN', 'PATHO'], 21, [SEC(1), HE(1), READ(1)], { ihc: true, sample: 'BLOCK' }),
  'MCRT-ONLY': T('Sections from blocks only (serial, step or complex)', 'Serial,Step,Complex Micro Only', ['MICRO'], 7, [SEC(1)]),
  'MCRT-MOLEC': T('Molecular work from blocks or cores, with pathology', 'Extractions From Blck,Core,etc', ['MICRO', 'STAIN', 'IMAGE', 'PATHO'], 30, [SEC(1), HE(1), SCAN20(1), READ(1)], { ihc: true, sample: 'BLOCK' }),
  'STAIN-ONLY': T('Staining of unstained slides, no pathology', 'Stain Slide Frm UnStain Slide', ['STAIN'], 7, [HE(1)], { ihc: true, sample: 'SLIDES' }),
  'STAIN-PATH': T('Staining of unstained slides, with pathology', 'Stain Slide Frm Unstain Slide', ['STAIN', 'PATHO'], 14, [HE(1), READ(1)], { ihc: true, sample: 'SLIDES' }),
  'PATH-ONLY': T('Pathology of slides or digital images', 'Path From Slides Or Dig Images', ['PATHO'], 14, [READ(1)]),
  'IMAGE-WSI': T('Slide scanning only', 'Digital Imaging Only', ['IMAGE'], 5, [SCAN20(1)]),
  'BLOOD': T('Blood (clinical pathology)', 'Blood', ['BLOOD'], 3, [['BLOOD', 'HP002101', 1]]),
  'XENIUM': T('10x Xenium spatial', null, ['MICRO', 'STAIN', 'SPATL', 'IMAGE'], 30, [SEC(1), HE(1), ['IMAGE', 'HP001007', 1]]),
  'LABOR': T('Labor', 'Labor', [], 14, []),
  'TECH-DEV': T('Technical development', 'Any And Everything', [], 30, []),
};
// The type New request starts from when nothing else says (necropsy, slides and pathology).
export const DEFAULT_TYPE = 'NEC-PATH';
// The pilot's own types before version 16, and the PHL.exe type each became.
export const OLD_TYPE_CODES = { 'NECRO-FULL': 'NEC-PATH', HISTO: 'TRM-HSTAIN', MOLEC: 'MCRT-STAIN', SCAN: 'IMAGE-WSI', 'PATH-ONLY': 'PATH-ONLY', XENIUM: 'XENIUM' };

// Fixatives on a request: PHL.exe's list (set FIXAT). NONE is fresh or frozen tissue. ihc: how the IHC catalog writes it.
export const REQUEST_FIXATIVES = [
  ['10%NBF', '10% neutral buffered formalin', '10% NBF'], ['4%PFA', '4% paraformaldehyde', '4% PFA'], ['70%ETOH', '70% ethanol', '70% ethanol'],
  ['ZINCFORM', 'Zinc formalin', 'Zinc formalin'], ['BOU', "Bouin's", "Bouin's"], ['CAR', "Carnoy's", "Carnoy's"], ['TEL', "Telly's", 'Other'],
  ['HISTOCHO', 'HistoChoice', 'Other'], ['MULTI', 'Multiple fixatives', 'Other'], ['NONE', 'None (fresh or frozen)', 'Fresh frozen (OCT)'],
  ['UNKNOWN', 'Unknown', 'Other'], ['OTHER', 'Other', 'Other'],
];
export const fixativeName = (code) => REQUEST_FIXATIVES.find(([c]) => c === code)?.[1] || code || '';
export const ihcFixativeOf = (code) => REQUEST_FIXATIVES.find(([c]) => c === code)?.[2] || 'Other';

// What happens to the investigator's tissue after the work: PHL.exe's list (set IDISP).
export const TISSUE_DISPOSITIONS = [['RTRN', 'Return to investigator'], ['DISC', 'Discard']];

// Species: the LIMS's own codes (subjectType and restricted drive how human material is kept), with the PHL.exe code each
// stands for (set SPECI). PHL.exe has no organoid code; its other species are listed after.
export const SPECIES = {
  MOUSE: { name: 'Mouse', subjectType: 'MOUSE', restricted: false, phl: 'MUS' },
  RAT: { name: 'Rat', subjectType: 'RAT', restricted: false, phl: 'RAT' },
  HUMAN: { name: 'Human (coded)', subjectType: 'HUMAN_DONOR', restricted: true, phl: 'HUMAN' },
  PDX: { name: 'PDX model', subjectType: 'PDX_MODEL', restricted: true, phl: 'MUS X HUM' },
  ORGANOID: { name: 'Organoid line', subjectType: 'ORGANOID_LINE', restricted: true, phl: null },
  BLT: { name: 'Humanized mouse (BLT)', subjectType: 'OTHER', restricted: false, phl: 'BLT' },
  MUSXDOG: { name: 'Canine xenograft in mouse', subjectType: 'OTHER', restricted: false, phl: 'MUS X DOG' },
  DOG: { name: 'Dog', subjectType: 'OTHER', restricted: false, phl: 'DOG' },
  CAT: { name: 'Cat', subjectType: 'OTHER', restricted: false, phl: 'CAT' },
  LION: { name: 'Other felid', subjectType: 'OTHER', restricted: false, phl: 'LION' },
  PIG: { name: 'Pig', subjectType: 'OTHER', restricted: false, phl: 'PIG' },
  RABBIT: { name: 'Rabbit', subjectType: 'OTHER', restricted: false, phl: 'RAB' },
  RHESUS: { name: 'Rhesus macaque', subjectType: 'OTHER', restricted: false, phl: 'RM' },
  MACAQUE: { name: 'Macaque (PHL.exe code PM)', subjectType: 'OTHER', restricted: false, phl: 'PM' },
  AGM: { name: 'African green monkey', subjectType: 'OTHER', restricted: false, phl: 'AGM' },
  SOOTY: { name: 'Sooty mangabey', subjectType: 'OTHER', restricted: false, phl: 'SM' },
  CHIMP: { name: 'Chimpanzee', subjectType: 'OTHER', restricted: false, phl: 'PT' },
  ZEBRAFISH: { name: 'Zebrafish', subjectType: 'OTHER', restricted: false, phl: 'FISH' },
  FROG: { name: 'Clawed frog (Xenopus)', subjectType: 'OTHER', restricted: false, phl: 'FROG' },
  WOODCHUCK: { name: 'Woodchuck', subjectType: 'OTHER', restricted: false, phl: 'WOODCHUCK' },
  OTHER: { name: 'Other', subjectType: 'OTHER', restricted: false, phl: null },
};

export const DICTIONARIES = {
  sites: ['Diffuse', 'Multifocal', 'Focal', 'Left', 'Right', 'Bilateral', 'Cranial', 'Caudal', 'Left lateral lobe', 'Median lobe', 'Right lobe', 'Caudate lobe', 'Cortex', 'Medulla', 'Capsule'],
  morphology: ['Mass', 'Nodule', 'Cyst', 'Enlarged', 'Small', 'Discoloration', 'Focus', 'Foci', 'Adhesion', 'Fluid', 'Hemorrhage', 'Thickened', 'Ulcer', 'Abscess', 'Missing'],
  shapes: ['Round', 'Oval', 'Irregular', 'Plaque-like', 'Pedunculated', 'Multilobulated'],
  colors: ['White', 'Tan', 'Pale', 'Red', 'Dark red', 'Black', 'Yellow', 'Green', 'Mottled', 'Gray'],
  consistencies: ['Soft', 'Firm', 'Hard', 'Fluctuant', 'Friable', 'Gritty'],
  fixation: ['NBF', 'OCT', 'LN2', 'PBS'],
  fates: ['Scheduled euthanasia', 'Moribund euthanasia', 'Found dead', 'Accidental death'],
  conditions: ['Good', 'Mild autolysis', 'Moderate autolysis', 'Severe autolysis'],
  physicalIds: ['Ear tag', 'Ear punch', 'Tattoo', 'Toe clip', 'Microchip', 'Cage card only'],
};

// Billable necropsy procedures. Approving a necropsy turns the ticked ones into pending charges.
export const NECROPSY_EXTRAS = [
  { key: 'terminalBleed', label: 'Terminal bleed (heart stick)', code: 'HP002005', kind: 'check' },
  { key: 'bloodCollection', label: 'Blood collection', code: 'HP002021', kind: 'check' },
  { key: 'boneMarrowSmear', label: 'Bone marrow smear', code: 'HP002010', kind: 'check' },
  { key: 'biohazard', label: 'Biohazard disposal', code: 'HP002006', kind: 'check' },
  { key: 'snapFreezeTubes', label: 'Snap-frozen tubes', code: 'HP002016', kind: 'count' },
  { key: 'bloodSmearPairs', label: 'Blood smears (pairs of slides)', code: 'HP002019', kind: 'count' },
];
export const PERFUSION_CODES = { whole: 'HP002007', lung: 'HP002008', liver: 'HP002009' };

// Pathologists an investigator can name on an IHC request. Fictional placeholders; replace with MHL's list.
export const PATHOLOGISTS = ['Any MHL pathologist', 'Dr. N. Achterberg', 'Dr. K. Mensah', 'Dr. P. Szabo'];

const organ = (name, weigh, block) => ({ organ: name, weigh, block });
export const PROTOCOLS = [
  { id: 1, name: 'Mouse full necropsy (standard)', bodyWeight: true, perfusion: '',
    organs: [organ('Brain', true, 1), organ('Heart', true, 2), organ('Lungs', true, 2), organ('Thymus', false, 2), organ('Liver', true, 3),
      organ('Spleen', true, 4), organ('Kidneys', true, 4), organ('Adrenal glands', false, 5), organ('Pancreas', false, 5),
      organ('Lymph nodes', false, 5), organ('Stomach', false, 6), organ('Small intestine', false, 6), organ('Large intestine', false, 6),
      organ('Skin', false, 7), organ('Skeletal muscle', false, 7), organ('Femur and bone marrow', false, 8),
      organ('Reproductive tract', false, 9), organ('Urinary bladder', false, 9)] },
  { id: 2, name: 'Tumor study (targeted)', bodyWeight: true, perfusion: '',
    organs: [organ('Tumor', true, 1), organ('Lungs', true, 2), organ('Liver', true, 3), organ('Spleen', true, 4), organ('Lymph nodes', false, 5)] },
  { id: 3, name: 'Lung perfusion', bodyWeight: true, perfusion: 'lung',
    organs: [organ('Lungs', true, 1), organ('Trachea', false, 1), organ('Heart', true, 2), organ('Liver', true, 3)] },
];
