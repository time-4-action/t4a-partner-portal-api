/**
 * Logs every request. The Shopify install routes are logged without their query: it carries the
 * one-time code and the signed state of the install.
 */
module.exports = (req, res, next) => {
    const [path] = req.url.split('?');
    const url = path.toLowerCase().includes('/shopify/') ? path : req.url;
    console.log(`${new Date().toISOString()} - ${req.method} request to ${url}`);
    next(); // Move to the next function
};
