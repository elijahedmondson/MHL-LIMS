#!/usr/bin/env python3
"""Writes pilot/samples/nas-open-work/NAS-open-work-sample.xlsx: a made-up export of NAS open work laid out like the real
one (NAS website, Account > Work, Open tab, export to Excel: one sheet "Your Work", 17 columns, amounts as text such as
"$1,200.00", Submitted as an Excel date and time, "N/A" for blanks). Everyone and every number in it is invented.

Its NAS numbers are the pilot seed's (CS900412 and so on, a range NAS has not reached), so importing it under
Billing > NAS budgets shows each kind of change: authorized amounts raised, a revised estimate not authorized yet,
billing in NAS from before the LIMS, billing over the estimate (CS900501), an expired approval, new NAS requests to add, requests
waiting for the fiscal authority, a row of another service area, unreadable cells, and a seed NAS request missing from
the file (CS900477).

    python3 tools/nas-samples/make_nas_sample.py
"""
from datetime import datetime
from pathlib import Path

from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill

HERE = Path(__file__).resolve().parent
OUT = HERE.parent.parent / 'pilot' / 'samples' / 'nas-open-work' / 'NAS-open-work-sample.xlsx'

HEAD = [
    'Request ID', 'Submitted', 'Requester', 'Supervisor', 'Lead Service Area', 'Status', 'Estimate', 'Tags', 'Total Billed Amount',
    'Institute/Division', 'Study or Project Name. Helps groups with more than one NCI-F PID funding source keep track',
    'Annual FY Budget.  Enter value. e.g. 10,000  Omit the dollar sign.  ',
    'Approval Expiry Date (Select. Click header to change year. e.g. Last Friday in Sept for Gov funds ',
    'Colleagues / Authorized Users: List staff authorized by the PI/fiscal authority to submit work',
    'Additional Comments', 'Financial account, NCI-F Project ID (e.g., 602.001.001.00#)', 'Preferred Annual Approval Billing Start Date',
]
MHL = 'Molecular Histopathology Laboratory (MHL)'
WIP = 'Work In Progress'
AUTH = 'Fully Reviewed and Authorized'
PRA = 'Pending Requester Acceptance'
PFA = 'Pending Fiscal Authority Review'
TAG = 'ODRS/OSTR (-)'
NA = 'N/A'


def money(v):
    return f'${v:,.2f}'


# id, submitted, requester, supervisor, area, status, estimate, billed, institute, project, fy budget, expires, users, comments, account, billing start
ROWS = [
    # Seed NAS requests: what NAS says now.
    ('CS900412', datetime(2026, 10, 6, 9, 14), 'Adaeze Okafor', 'Okafor, Adaeze', MHL, WIP, money(4200), money(1532.04), 'NCI-Center for Cancer Research - Frederick',
     'KrasG12D; Trp53 lung tumor study', NA, NA, 'Tobi Eze', NA, '600.616.15.01.024.001.0091.004', NA),
    ('CS900430', datetime(2026, 11, 19, 15, 2), 'Maren Lindqvist', 'Lindqvist, Maren', MHL, WIP, money(3500), money(0), 'NCI-Center for Cancer Research - Bethesda',
     'PDX immune panel', NA, NA, NA, 'Estimate revised for two more sections per tumor.', NA, NA),
    ('CS900441', datetime(2026, 11, 26, 11, 40), 'Ilias Petrakis', 'Petrakis, Ilias', MHL, PRA, money(3100), money(0), 'NCI-Center for Cancer Research - Bethesda',
     'Colon organoid Xenium', NA, NA, NA, NA, NA, NA),
    ('CS900446', datetime(2026, 12, 4, 8, 55), 'Samir Haddad', 'Haddad, Samir', MHL, WIP, money(600), money(0), 'NCI-Center for Cancer Research - Bethesda',
     'Pathology review, submitted slides', money(600), '11/30/2026', NA, NA, NA, '12/01/2026'),
    ('CS900452', datetime(2026, 12, 7, 13, 21), 'Jordan Rivera', 'Rivera, Jordan', MHL, WIP, money(650), money(0), 'NCI-Center for Cancer Research - Frederick',
     'Whole-slide scanning, two boxes', NA, NA, NA, NA, NA, NA),
    ('CS900458', datetime(2026, 12, 12, 10, 3), 'Cole Brennan', 'Brennan, Cole', MHL, WIP, money(2100), money(0), 'NCI-Center for Cancer Research - Frederick',
     'Lung perfusion pilot', NA, NA, 'Ana Ruiz, Cole Brennan', NA, NA, NA),
    ('CS900471', datetime(2026, 12, 8, 16, 47), 'Grace Abernathy', 'Abernathy, Grace', MHL, AUTH, money(5000), money(0), 'NCI-Center for Cancer Research - Bethesda',
     'Neuroblastoma PDX efficacy', NA, NA, NA, NA, NA, NA),
    ('CS900474', datetime(2026, 12, 10, 9, 30), 'Kenji Sato', 'Sato, Kenji', MHL, WIP, money(4800), money(1200), 'NCI-Center for Cancer Research - Bethesda',
     'RNAscope on glioma blocks (first 6 blocks done before the LIMS)', NA, NA, NA, NA, NA, NA),
    ('CS900479', datetime(2026, 12, 9, 14, 12), 'Eszter Varga', 'Varga, Eszter', MHL, WIP, money(1500), money(0), 'NCI-Center for Cancer Research - Bethesda',
     'Opal 6-plex, PDX', NA, NA, NA, NA, NA, NA),
    ('CS900480', datetime(2026, 12, 11, 12, 0), 'Lucia Ferreira', 'Ferreira, Lucia', MHL, WIP, money(1200), money(0), 'NCI-Center for Cancer Research - Frederick',
     'Ferroptosis IHC', NA, NA, NA, NA, NA, NA),
    ('CS900482', datetime(2026, 12, 14, 8, 20), 'Daniel Whitcombe', 'Whitcombe, Daniel', MHL, AUTH, money(900), money(0), 'NCI-Center for Cancer Research - Bethesda',
     'CD8 on mouse liver', NA, NA, NA, NA, NA, NA),
    ('CS900486', datetime(2026, 12, 13, 17, 5), 'Adaeze Okafor', 'Okafor, Adaeze', MHL, WIP, money(1500), money(0), 'NCI-Center for Cancer Research - Frederick',
     'Ki-67 follow-on', NA, NA, NA, NA, NA, NA),
    # Authorized in NAS, not in the pilot yet.
    ('CS900501', datetime(2026, 12, 2, 10, 44), 'Morgan Hartley', 'Hartley, Morgan', MHL, WIP, money(6400), money(6512.75), 'NIAID-Division of Intramural Research',
     'Xenium on mouse brain sections (run before the LIMS)', NA, NA, 'Morgan Hartley', NA, NA, NA),
    ('CS900502', datetime(2026, 12, 3, 9, 26), 'Quinn Oyelaran', 'Brandt, Helena', MHL, AUTH, money(1850), money(0), 'NCI-Center for Cancer Research - Bethesda',
     'IHC panel on canine lymphoma FFPE blocks', NA, NA, 'Quinn Oyelaran, Helena Brandt', NA, '# 600.616.15.01.024.001.0099.001', NA),
    ('CS900503', datetime(2026, 9, 1, 13, 18), 'Rosa de la Cruz', 'de la Cruz, Rosa', MHL, WIP, money(10000), money(3215.4), 'WGMCC\r\n-N/A',
     'Annual histology support FY27', money(10000), '09/30/2027', 'Rosa de la Cruz, Lee Park', 'For FY27', '600.516.15.01.024.001.0088.002', '10/01/2026'),
    # Not authorized yet: listed, not added.
    ('CS900504', datetime(2026, 12, 10, 16, 30), 'Avery Lund', 'Lund, Avery', MHL, PFA, money(2300), money(0), 'NIDDK-N/A',
     'Kidney histology, diabetic mice', money(2300), '08/27/2027', NA, NA, NA, '12/15/2026'),
    ('CS900505', datetime(2026, 12, 11, 11, 5), 'Noor Haddadin', 'Haddadin, Noor', MHL, PRA, money(780), money(0), 'NHGRI-N/A',
     'RNA extraction from FFPE blocks', NA, NA, NA, NA, NA, NA),
    # Another service area, and two lines with cells the LIMS cannot read.
    ('CS900506', datetime(2026, 12, 9, 9, 0), 'Avery Lund', 'Lund, Avery', 'Laboratory Animal Sciences Program (LASP)', WIP, money(950), money(0), 'NIDDK-N/A',
     'Breeding colony', NA, NA, NA, NA, NA, NA),
    ('CS900507', datetime(2026, 12, 12, 14, 40), 'Sam Ortiz', 'Ortiz, Sam', MHL, WIP, 'TBD', 'see invoice', 'NCI-Center for Cancer Research - Bethesda',
     'Frozen sections', NA, 'next September', NA, NA, NA, NA),
]


def main():
    OUT.parent.mkdir(parents=True, exist_ok=True)
    wb = Workbook()
    ws = wb.active
    ws.title = 'Your Work'
    ws.append(HEAD)
    for c in ws[1]:
        c.font = Font(bold=True)
        c.fill = PatternFill('solid', fgColor='C0C0C0')
    for r in ROWS:
        ws.append(list(r[:7]) + [TAG] + list(r[7:]))   # Tags sits between Estimate and Total Billed Amount
    for row in ws.iter_rows(min_row=2, min_col=2, max_col=2):
        for c in row:
            c.number_format = 'M/d/yyyy'
    for col, width in zip('ABCDEFGHIJKLMNOPQ', [11, 11, 22, 22, 38, 28, 12, 13, 18, 44, 50, 20, 22, 30, 30, 34, 22]):
        ws.column_dimensions[col].width = width
    wb.save(OUT)
    print(f'Wrote {OUT} ({len(ROWS)} rows)')


if __name__ == '__main__':
    main()
