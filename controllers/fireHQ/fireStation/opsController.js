const FireStaff = require('../../../models/FireStaff');
const FireLeave = require('../../../models/FireLeave');
const FireCase = require('../../../models/FireCase');
const FireEquipment = require('../../../models/FireEquipment');
const FireAttendance = require('../../../models/FireAttendance');
const FireStation = require('../../../models/FireStation');

// 1. GET STAFF ROSTER (Screen 12)
const getStaffRoster = async (req, res) => {
    try {
        const stationId = req.user.id;
        const { shiftType } = req.query;
        const today = new Date(); // Aaj ki date

        // 1. Station ke saare staff nikalo
        const staffList = await FireStaff.find({ 
            stationId, 
            currentShift: shiftType === 'Night' ? 'Shift B' : 'Shift A' 
        });

        const rosterData = await Promise.all(staffList.map(async (staff) => {
            let checkInTime = "--:--";
            let dutyStatus = "OFF-DUTY"; // Default status

            // --- A. LIVE CHECK-IN CHECK ---
            // Sabse pehle dekho kya banda abhi On-Duty (Active) hai?
            if (staff.status === 'Active') {
                dutyStatus = "ON-DUTY";
                const lastAttendance = await FireAttendance.findOne({ staffId: staff._id }).sort({ createdAt: -1 });
                if (lastAttendance) {
                    checkInTime = new Date(lastAttendance.checkIn).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true });
                }
            } 
            
            // --- B. LIVE LEAVE CHECK (Date based) ---
            // Agar banda Active nahi hai, toh check karo kya aaj uski Approved Leave chal rahi hai?
            if (dutyStatus === "OFF-DUTY") {
                const activeLeave = await FireLeave.findOne({
                    staffId: staff._id,
                    status: 'Approved',
                    fromDate: { $lte: today }, // Chutti shuru ho chuki ho (Start Date <= Today)
                    toDate: { $gte: today }    // Chutti abhi khatam na hui ho (End Date >= Today)
                });

                if (activeLeave) {
                    dutyStatus = "LEAVE";
                }
            }

            return {
                id: staff._id,
                name: staff.fullName,
                rank: staff.rank,
                badge: staff.badgeId,
                dutyStatus: dutyStatus, // ON-DUTY, LEAVE, or OFF-DUTY
                checkInTime: checkInTime
            };
        }));

        res.json({
            success: true,
            stats: {
                totalPresent: rosterData.filter(s => s.dutyStatus === 'ON-DUTY').length,
                totalOnLeave: rosterData.filter(s => s.dutyStatus === 'LEAVE').length,
                totalStaff: staffList.length
            },
            data: rosterData
        });
    } catch (error) { 
        res.status(500).json({ success: false, message: error.message }); 
    }
};

// 2. UPDATE LEAVE STATUS (Sync Status with Roster)
const updateLeaveStatus = async (req, res) => {
    try {
        const { status, rejectionReason } = req.body;
        // Bas Leave record ko update karo
        const leave = await FireLeave.findByIdAndUpdate(
            req.params.id, 
            { status, rejectionReason }, 
            { new: true }
        );
        res.json({ success: true, message: `Leave ${status} successfully.` });
    } catch (error) { res.status(500).json({ message: error.message }); }
};



// Shift Impact Analysis (Dynamic On-Duty Shortage Calculation - Screen 53/54)
const checkLeaveImpact = async (req, res) => {
    try {
        const stationId = req.user.id;
        const [totalStaff, activeOnDuty, station] = await Promise.all([
            FireStaff.countDocuments({ stationId }),
            FireStaff.countDocuments({ stationId, status: 'Active' }),
            FireStation.findById(stationId).select('isEmergencyModeActive').lean()
        ]);

        const isShortage = totalStaff > 0 && (activeOnDuty / totalStaff) < 0.5;

        res.json({
            success: true,
            totalStaff,
            activeOnDuty,
            isShortage,
            impact: isShortage ? "Duty staff shortage detected (<50% active)" : "Sufficient staff available on duty",
            message: station?.isEmergencyModeActive 
                ? "Auto reject non-critical leave mode is active" 
                : "Normal leave approval mode is active"
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};


// Detailed Equipment View (Dynamic DB Values - Screen 58)
const getEquipmentDetails = async (req, res) => {
    try {
        const item = await FireEquipment.findById(req.params.id).populate('stationId', 'stationName');
        if (!item) return res.status(404).json({ message: "Not found" });

        const totalQty = Number(item.totalQty || 0);
        const inServiceQty = item.inService !== undefined ? Number(item.inService) : totalQty;
        const inStorageQty = item.inStorage !== undefined ? Number(item.inStorage) : Math.max(0, totalQty - inServiceQty);

        // Build dynamic specifications from item.specifications object
        const specEntries = item.specifications && typeof item.specifications === 'object'
            ? Object.entries(item.specifications).map(([key, val]) => ({ label: key, value: String(val) }))
            : [];

        const finalSpecifications = [
            { label: "Category", value: item.category || "General Equipment" },
            { label: "Serial Number", value: item.serialNumber || "N/A" },
            ...specEntries
        ];

        res.json({
            success: true,
            data: {
                equipmentName: item.equipmentName,
                status: item.status,
                stats: {
                    total: totalQty,
                    inService: inServiceQty,
                    inStorage: inStorageQty
                },
                specifications: finalSpecifications,
                currentAllocation: [
                    { name: "Active Service Units", sub: item.stationId?.stationName || "Station Fleet", qty: inServiceQty },
                    { name: "Station Supply Storage", sub: "Reserve Inventory", qty: inStorageQty }
                ]
            }
        });
    } catch (error) { 
        res.status(500).json({ message: error.message }); 
    }
};

const getFireTypes = async (req, res) => {
    try {
        // Mongoose model se enum values nikalne ka dynamic tarika
        const fireTypes = FireCase.schema.path('fireType').enumValues;

        // Saath hi agar Severity aur Damage Level bhi chahiye toh (Optional but useful for Flutter)
        const severities = FireCase.schema.path('severity').enumValues;
        const damageLevels = FireCase.schema.path('damageImpact.damageLevel').enumValues;

        res.json({
            success: true,
            data: {
                fireTypes: fireTypes,        // ['Residential', 'Industrial', 'Forest', 'Vehicle', 'Other']
                severities: severities,      // ['Low', 'Medium', 'High', 'Critical']
                damageLevels: damageLevels   // ['Minor', 'Major', 'Total', 'Minor Structural Damage']
            }
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// 2. MANAGE LEAVE REQUESTS (Screen 3)
const getPendingLeaves = async (req, res) => {
    try {
        const leaves = await FireLeave.find({ stationId: req.user.id, status: 'Pending' }).populate('staffId');
        res.json({ success: true, data: leaves });
    } catch (error) { res.status(500).json({ message: error.message }); }
};



// 1. Dropdown: Get Station Staff List (Figma: "Requesting For")
const getStaffForDropdown = async (req, res) => {
    try {
        const staff = await FireStaff.find({ stationId: req.user.id })
            .select('fullName rank badgeId');
        res.json({ success: true, data: staff });
    } catch (error) { res.status(500).json({ message: error.message }); }
};

// 2. Dropdown: Get Leave Enums (Figma: "Leave Category")
const getLeaveEnums = (req, res) => {
    // Model se direct enums nikal kar bhejna
    const enums = FireLeave.schema.path('leaveType').enumValues;
    res.json({ success: true, data: enums });
};
// const updateLeaveStatus = async (req, res) => {
 
//     try {
 
//         // Extract status and rejectionReason from req.body
 
//         const { status, rejectionReason } = req.body;
 
//         // Prepare data to update
 
//         const updateData = { status };
 
//         if (status === 'Rejected' && rejectionReason) {
 
//             updateData.rejectionReason = rejectionReason;
 
//         }
 
//         const leave = await FireLeave.findByIdAndUpdate(req.params.id, updateData, { new: true });
 
//         res.json({ success: true, message: `Leave ${status}`, data: leave });
 
//     } catch (error) {
 
//         // Fixed typo: error.Message -> error.message
 
//         res.status(500).json({ message: error. Message });
 
//     }
 
// };
 
 
// 3. APPLY FOR LEAVE (POST Request)
const applyLeave = async (req, res) => {
    try {
        const { staffId, leaveType, fromDate, toDate, reason } = req.body || {};

        if (!staffId) {
            return res.status(400).json({ success: false, message: "staffId is required in request body" });
        }

        const start = fromDate ? new Date(fromDate) : new Date();
        const end = toDate ? new Date(toDate) : new Date();
        
        // FIX: NaN duration prevention
        let durationDays = Math.ceil(Math.abs(end - start) / (1000 * 60 * 60 * 24)) + 1;
        if (isNaN(durationDays) || durationDays <= 0) durationDays = 1;

        let attachmentUrl = null;
        if (req.file) {
            let p = req.file.path.replace(/\\/g, '/');
            attachmentUrl = p.startsWith('public/') ? p.replace('public/', '/') : (p.startsWith('/') ? p : '/' + p);
        }

        const newLeave = await FireLeave.create({
            staffId,
            stationId: req.user.id,
            leaveType: leaveType || 'Casual',
            fromDate: start,
            toDate: end,
            duration: durationDays,
            reason: reason || "Leave requested",
            attachment: attachmentUrl, 
            status: 'Pending'
        });

        res.status(201).json({ success: true, message: "Submitted", data: newLeave });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// 3. UPDATE ONGOING CASE STATUS (Screen 5)
const updateCaseSeverity = async (req, res) => {
    try {
        const { severityStatus } = req.body; // e.g., "Fire Contained - Cooling Process"
        const updatedCase = await FireCase.findByIdAndUpdate(
            req.params.id,
            { remarks: severityStatus },
            { new: true }
        );
        res.json({ success: true, message: "Status Updated", data: updatedCase });
    } catch (error) { res.status(500).json({ message: error.message }); }
};

// 4. SUBMIT FINAL INCIDENT REPORT (Screen 10)
const submitFinalReport = async (req, res) => {
    try {
        const { id } = req.params;

        const existingCase = await FireCase.findById(id);
        if (!existingCase) return res.status(404).json({ success: false, message: "Case not found" });

        const { 
            incidentType, damageLevel, injuries, casualties, 
            trucksAssigned, firefightersCount, equipmentUsed 
        } = req.body;

        // FIX: Safe file extraction aur clean URL path
        let incidentImages = [];
        if (req.files && req.files['incidentImages']) {
            incidentImages = req.files['incidentImages'].map(f => {
                let p = f.path.replace(/\\/g, '/');
                return p.startsWith('public/') ? p.replace('public/', '/') : (p.startsWith('/') ? p : '/' + p);
            });
        }

       const updatedCase = await FireCase.findByIdAndUpdate(id, {
            status: 'Closed',
            resolvedAt: Date.now(),
            fireType: incidentType || 'Other',
            incidentImages: incidentImages.length > 0 ? incidentImages : existingCase.incidentImages,
            resourcesUsed: {
                trucksAssigned: Number(trucksAssigned) || 0, // 👈 Fixed key name matching FireCase schema
                personnelCount: Number(firefightersCount) || 0,
                equipmentList: typeof equipmentUsed === 'string' ? equipmentUsed.split(',') : (equipmentUsed || [])
            },
            damageImpact: {
                damageLevel: damageLevel || "Minor",
                injuries: Number(injuries) || 0,
                casualties: Number(casualties) || 0
            }
        }, { new: true, runValidators: true });

        res.json({ success: true, message: "Final Report Submitted", data: updatedCase });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};


// List Equipment
const getEquipment = async (req, res) => {
    try {
        const items = await FireEquipment.find({ stationId: req.user.id });
        res.json({ success: true, data: items });
    } catch (error) { res.status(500).json({ message: error.message }); }
};

// Add New Item (Screen 8)
const addEquipment = async (req, res) => {
    try {
        const item = await FireEquipment.create({ ...req.body, stationId: req.user.id });
        res.status(201).json({ success: true, data: item });
    } catch (error) { res.status(500).json({ message: error.message }); }
};

// Update Status (Screen 7)
const updateEquipmentStatus = async (req, res) => {
    try {
        const item = await FireEquipment.findByIdAndUpdate(req.params.id, req.body, { new: true });
        res.json({ success: true, data: item });
    } catch (error) { res.status(500).json({ message: error.message }); }
};

const toggleEmergencyMode = async (req, res) => {
    try {
        const station = await FireStation.findById(req.user.id);
        station.isEmergencyModeActive = !station.isEmergencyModeActive;
        await station.save();

        res.json({ 
            success: true, 
            message: `Emergency Mode ${station.isEmergencyModeActive ? 'ON' : 'OFF'}`,
            isActive: station.isEmergencyModeActive 
        });
    } catch (error) { res.status(500).json({ message: error.message }); }
};


const reassignStaffShift = async (req, res) => {
    try {
        const { staffId, newShift } = req.body; // newShift: 'Shift A' or 'Shift B'
        await FireStaff.findByIdAndUpdate(staffId, { currentShift: newShift });
        res.json({ success: true, message: "Shift reassigned successfully" });
    } catch (error) { res.status(500).json({ message: error.message }); }
};

module.exports = {
    getStaffRoster,
    checkLeaveImpact,
    getEquipmentDetails,
    getFireTypes,
    getPendingLeaves,
    updateLeaveStatus,
    updateCaseSeverity,
    submitFinalReport,
    getEquipment,
    addEquipment,
    updateEquipmentStatus,
    applyLeave,
    toggleEmergencyMode,
    reassignStaffShift, getStaffForDropdown, getLeaveEnums
};