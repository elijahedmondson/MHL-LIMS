// Printing for the tracking form and labels (New request, part 3).
// mhlLims.printThen(nextUrl): opens the browser's print dialog once the page has drawn, and when the dialog closes
// (printed or cancelled) goes on to nextUrl, if one is given. After Create the LIMS prints the tracking form, then the
// labels, then shows the request (open question 116). A browser cannot print without its dialog (question 117).
window.mhlLims = window.mhlLims || {};
window.mhlLims.printThen = function (nextUrl) {
    if (nextUrl) {
        // replace, not assign: Back must not land on a page that prints again.
        window.addEventListener('afterprint', function () { window.location.replace(nextUrl); }, { once: true });
    }
    // A moment for the barcodes and fonts to finish drawing before the print preview is made.
    window.setTimeout(function () { window.print(); }, 400);
};
