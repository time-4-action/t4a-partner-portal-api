const { generateRechargeXml } = require('../services/recharge.service');
const { share } = require('../utils/share');

exports.getAllXml = async (req, res) => {
    try {
        const xml = await share('recharge xml', generateRechargeXml);
        res.setHeader('Content-Type', 'application/xml; charset=utf-8');
        res.send(xml);
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
