const NursingPrescriptionRequest = require('../../../models/NursingPrescriptionRequest');
const Nurse = require('../../../models/Nurse');
const NurseBooking = require('../../../models/NurseBooking');
const moment = require('moment');
const crypto = require('crypto');
const mongoose = require('mongoose');
const fs = require('fs');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const Groq = require('groq-sdk');
const CareService = require('../../../models/CareService');

const { getDistance } = require('../../../utils/helpers');
const { createRazorpayOrder, verifyRazorpaySignature, fetchAndMapRazorpayPayment } = require('../../../utils/razorpay');
const { sendPushNotification, notifyAdminsAndVendor } = require('../../../utils/notification');

// 1. UPLOAD PRESCRIPTION & PARSE (Static in Dev, Gemini/Groq AI + DB Matching in Production)
const uploadAndParsePrescription = async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ success: false, message: "Prescription image is required" });
        }

        const imagePath = req.file.path.replace(/\\/g, "/");
        let detectedServices = [];
        let extractedText = "";

        // 1. DEVELOPMENT MODE: Keep Static Response Intact
        if (process.env.NODE_ENV === 'development') {
            extractedText = "Patient needs daily glucose tracking, wound dressing hygiene, and periodic medication injections.";
            detectedServices = [
                { title: "Wound Dressing Care", description: "Identified for daily hygiene requirements" },
                { title: "Injection & IV Support", description: "Identified for injection requirements" }
            ];
        } else {
            // 2. PRODUCTION MODE: Real AI Vision OCR (Gemini / Groq) + CareService DB Matching
            try {
                const fileBuffer = fs.readFileSync(req.file.path);
                const base64Image = fileBuffer.toString("base64");
                const mimeType = req.file.mimetype || "image/jpeg";

                // Fetch active master nursing services from DB to help AI map accurate titles
                const masterServices = await CareService.find().select('category subCategory description').limit(40).lean();
                const catalogContext = masterServices.map(s => `${s.subCategory} (${s.category})`).join(', ');

                const promptText = `You are a clinical nursing AI assistant. Read this medical prescription image and extract:
1. "extractedText": A concise summary of all nursing care procedures, injections, dressings, vitals monitoring, or home-care instructions written in the prescription.
2. "detectedServices": An array of objects [{"title": "Service Name", "description": "Why this nursing care is needed"}] matching the prescription. If applicable, prefer matching from our catalog: [${catalogContext}].
Return ONLY valid JSON in format: {"extractedText": "...", "detectedServices": [{"title": "...", "description": "..."}]}`;

                let aiRawJson = null;

                // Option A: Google Gemini Vision AI
                if (process.env.GEMINI_API_KEY) {
                    const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
                    const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash-lite" });

                    const result = await model.generateContent([
                        promptText,
                        {
                            inlineData: {
                                data: base64Image,
                                mimeType: mimeType
                            }
                        }
                    ]);
                    aiRawJson = result.response.text();
                } 
                // Option B: Groq Multimodal Vision Fallback
                else if (process.env.GROQ_API_KEY) {
                    const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });
                    const chatCompletion = await groq.chat.completions.create({
                        model: "meta-llama/llama-4-scout-17b-16e-instruct",
                        messages: [
                            {
                                role: "user",
                                content: [
                                    { type: "text", text: promptText },
                                    { type: "image_url", image_url: { url: `data:${mimeType};base64,${base64Image}` } }
                                ]
                            }
                        ],
                        temperature: 0.1
                    });
                    aiRawJson = chatCompletion.choices[0]?.message?.content || "";
                }

                if (aiRawJson) {
                    const cleanedJson = aiRawJson.replace(/```json|```/gi, '').trim();
                    const parsed = JSON.parse(cleanedJson);
                    extractedText = parsed.extractedText || "";
                    if (Array.isArray(parsed.detectedServices)) {
                        detectedServices = parsed.detectedServices.map(s => ({
                            title: String(s.title || "Nursing Care"),
                            description: String(s.description || "Recommended based on prescription")
                        }));
                    }
                }
            } catch (err) {
                console.error("Production AI Prescription Parse Error:", err.message);
                extractedText = "";
                detectedServices = [];
            }
        }

        res.json({
            success: true,
            prescriptionImage: imagePath,
            extractedText,
            detectedServices
        });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// BROADCAST PRESCRIPTION REQUEST (Crash-Proof Distance & Top 10 Candidate Match)
// Endpoint: POST /user/nurse/prescription/broadcast
const broadcastPrescriptionRequest = async (req, res) => {
    try {
        let { prescriptionImage, services, lat, lng, address } = req.body;

        // Parse JSON string inputs if sent via FormData
        if (typeof services === 'string') {
            try { services = JSON.parse(services); } catch (e) {}
        }
        if (typeof address === 'string') {
            try { address = JSON.parse(address); } catch (e) {}
        }

        if (!prescriptionImage || !services || !Array.isArray(services) || services.length === 0 || !lat || !lng) {
            return res.status(400).json({ 
                success: false, 
                message: "Prescription image, services list, and coordinates (lat, lng) are required." 
            });
        }

        const userLat = parseFloat(lat);
        const userLng = parseFloat(lng);

        // 1. Fetch all active and approved Nurse Providers
        const allNurses = await Nurse.find({
            profileStatus: 'Approved',
            isActive: true
        }).select('_id name location phone profileImage rating city').lean();

        if (allNurses.length === 0) {
            return res.status(404).json({ 
                success: false, 
                message: "No nursing service providers found in platform registry." 
            });
        }

        // 2. Calculate real-world distance safely without GeoJSON indexing crash
        const nursesWithDistance = [];
        for (let nurse of allNurses) {
            if (nurse.location?.lat && nurse.location?.lng) {
                const dist = await getDistance(userLat, userLng, Number(nurse.location.lat), Number(nurse.location.lng));
                if (dist <= 25) { // 25km service radius
                    nursesWithDistance.push({ nurseId: nurse._id, distance: dist, nurseInfo: nurse });
                }
            }
        }

        if (nursesWithDistance.length === 0) {
            return res.status(404).json({ 
                success: false, 
                message: "No nursing service providers available within 25km radius." 
            });
        }

        // 3. Sort by nearest and pick top 10 candidates
        nursesWithDistance.sort((a, b) => a.distance - b.distance);
        const top10Candidates = nursesWithDistance.slice(0, 10).map(c => ({
            nurseId: c.nurseId,
            status: 'Pending'
        }));

        // Expiry: Exactly 6 hours from broadcast
        const expiresAt = moment().add(6, 'hours').toDate();

        const request = await NursingPrescriptionRequest.create({
            userId: req.user.id,
            prescriptionImage,
            services,
            location: { 
                lat: userLat, 
                lng: userLng, 
                address: address || {} 
            },
            candidateNurses: top10Candidates,
            expiresAt
        });

        // 4. Send Push Notifications to all candidate nurses
        for (let candidate of top10Candidates) {
            try {
                await sendPushNotification(
                    candidate.nurseId,
                    'nurse',
                    "📋 New Nursing Prescription Request!",
                    `New prescription care inquiry nearby. Tap to review and submit your proposal bill.`,
                    { requestId: request._id.toString(), type: 'new_prescription_inquiry' }
                );
            } catch (e) {}
        }

        res.status(201).json({
            success: true,
            message: `Prescription broadcasted successfully to ${top10Candidates.length} nearby nurses.`,
            requestId: request._id,
            expiresAt
        });

    } catch (error) {
        console.error("Broadcast Prescription Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};


const getUserPrescriptionHistory = async (req, res) => {
    try {
        const userId = req.user.id;
        
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 10;
        const skip = (page - 1) * limit;

        const total = await NursingPrescriptionRequest.countDocuments({ userId });

        const history = await NursingPrescriptionRequest.find({ userId })
            .populate({
                path: 'proposals.nurseId',
                select: 'name profileImage rating city experienceYears'
            })
            .populate('selectedNurseId', 'name profileImage rating city')
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(limit)
            .lean();

        const formattedHistory = history.map(request => {
            let calculatedStatus = request.status;
            if (new Date() > request.expiresAt && request.status === 'Broadcasted') {
                calculatedStatus = 'Expired';
            }

            // Extract Selected Vendor Flat Information
            let selectedVendorDetails = null;
            if (request.selectedNurseId) {
                selectedVendorDetails = {
                    vendorId: request.selectedNurseId._id,
                    vendorName: request.selectedNurseId.name, // 👈 Explicit Flat Name
                    vendorProfileImage: request.selectedNurseId.profileImage,
                    vendorRating: request.selectedNurseId.rating,
                    vendorCity: request.selectedNurseId.city
                };
            }

            return {
                requestId: request._id,
                prescriptionImage: request.prescriptionImage,
                services: request.services,
                location: request.location,
                requestStatus: calculatedStatus, // Broadcasted, Completed, Expired
                expiresAt: request.expiresAt,
                createdAt: request.createdAt,
                selectedVendor: selectedVendorDetails, // 👈 Flat structured details
                bookingId: request.bookingId || null,
                proposals: request.proposals.map(proposal => ({
                    proposalId: proposal._id,
                    vendorId: proposal.nurseId ? proposal.nurseId._id : null,
                    vendorName: proposal.nurseId ? proposal.nurseId.name : "Unknown Vendor", // 👈 Proposals Vendor Name
                    vendorProfileImage: proposal.nurseId ? proposal.nurseId.profileImage : null,
                    vendorRating: proposal.nurseId ? proposal.nurseId.rating : 0,
                    vendorExperience: proposal.nurseId ? proposal.nurseId.experienceYears : 0,
                    servicesPricing: proposal.servicesPricing,
                    consumablesUsed: proposal.consumablesUsed,
                    priceBreakdown: proposal.priceBreakdown,
                    status: proposal.status,
                    submittedAt: proposal.submittedAt
                }))
            };
        });

        res.json({
            success: true,
            totalItems: total,
            totalPages: Math.ceil(total / limit),
            currentPage: page,
            data: formattedHistory
        });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// 3. GET LIST OF PROPOSALS FOR THE USER
const getRequestProposals = async (req, res) => {
    try {
        const { requestId } = req.params;

        const request = await NursingPrescriptionRequest.findById(requestId)
            .populate('proposals.nurseId', 'name profileImage rating experienceYears');

        if (!request) {
            return res.status(404).json({ success: false, message: "Request not found" });
        }

        // Check if request has expired
        if (new Date() > request.expiresAt && request.status === 'Broadcasted') {
            request.status = 'Expired';
            await request.save();
        }

        res.json({
            success: true,
            status: request.status,
            expiresAt: request.expiresAt,
            proposals: request.proposals
        });

    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// @desc    Accept a Prescription Proposal and Generate Booking with Visit Schedule & Razorpay Order
// @route   POST /user/nurse/prescription/accept
// @access  Private (User)
const acceptProposalAndBook = async (req, res) => {
    try {
        const { requestId, proposalId, startDate, startTime } = req.body;
        const userId = req.user.id;

        // 1. Validation Checks
        const request = await NursingPrescriptionRequest.findById(requestId);
        if (!request) {
            return res.status(404).json({ success: false, message: "Prescription request not found." });
        }
        if (request.status !== 'Broadcasted') {
            return res.status(400).json({ success: false, message: "This inquiry is no longer active." });
        }

        if (new Date() > request.expiresAt) {
            request.status = 'Expired';
            await request.save();
            return res.status(400).json({ success: false, message: "This prescription inquiry has expired." });
        }

        const selectedProposal = request.proposals.id(proposalId);
        if (!selectedProposal) {
            return res.status(404).json({ success: false, message: "Selected proposal not found." });
        }

        const bId = `HKN-RX-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
        const finalPrice = Number(selectedProposal.priceBreakdown.totalPrice || 0);

        // 2. Generate Razorpay Order
        const rzpOrder = await createRazorpayOrder(finalPrice, `rx_receipt_${bId}`);

        // 3. Generate Service & Completion OTPs
        const dynamicServiceOTP = Math.floor(1000 + Math.random() * 9000).toString();
        const dynamicCompletionOTP = Math.floor(1000 + Math.random() * 9000).toString();

        const addr = request.location?.address || {};

        // 🚨 FIX: Establish valid visit schedule so Nurse staff knows when to arrive
        const scheduledStartDate = startDate ? moment(startDate).toDate() : new Date();
        const scheduledStartTime = startTime ? String(startTime).trim() : "10:00 AM";

        const booking = await NurseBooking.create({
            userId,
            nurseId: selectedProposal.nurseId,
            bookingId: bId,
            bookingType: 'Prescription',
            prescriptionRequestId: requestId,
            serviceDetails: {
                title: "Prescription Care Service",
                type: "Prescription Request",
                duration: "As prescribed",
                basePrice: selectedProposal.priceBreakdown.baseServicePrice
            },
            // Schedule attached so bureau and staff can see arrival date/time
            schedule: {
                startDate: scheduledStartDate,
                endDate: scheduledStartDate,
                startTime: scheduledStartTime,
                duration: "One day One Time"
            },
            priceBreakdown: {
                baseServicePrice: selectedProposal.priceBreakdown.baseServicePrice,
                originalBasePrice: selectedProposal.priceBreakdown.baseServicePrice,
                consumableTotal: selectedProposal.priceBreakdown.consumableTotal,
                taxAmount: selectedProposal.priceBreakdown.taxAmount,
                totalPrice: finalPrice,
                travelFee: 0,
                deliveryCharge: 0,
                originalTravelFee: 0,
                slotSurcharge: 0,
                fasterServiceCharge: 0,
                couponDiscount: 0
            },
            totalPrice: finalPrice,
            address: {
                name: addr.name || req.user.name || "Patient",
                phone: addr.phone || req.user.phone || "",
                houseNo: addr.houseNo || "",
                landmark: addr.landmark || "",
                city: addr.city || "",
                state: addr.state || "",
                pincode: addr.pincode || "",
                addressType: addr.addressType || "Home"
            },
            assessmentLocation: 'At Home',
            serviceOTP: dynamicServiceOTP,
            completionOTP: dynamicCompletionOTP,
            paymentMethod: 'Online',
            status: 'Pending',
            paymentStatus: 'Pending',
            prescriptionImage: request.prescriptionImage
        });

        return res.status(200).json({
            success: true,
            message: "Razorpay order generated successfully. Complete payment to confirm booking.",
            key_id: process.env.RAZORPAY_KEY_ID || process.env.RAZORPAY_TEST_KEY_ID,
            amount: rzpOrder.amount,
            currency: "INR",
            razorpayOrderId: rzpOrder.id,
            appointmentId: booking._id,
            bookingId: bId,
            requestId: request._id,
            proposalId: selectedProposal._id,
            scheduledDate: scheduledStartDate,
            scheduledTime: scheduledStartTime
        });

    } catch (error) {
        console.error("Accept Proposal Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};

// 2. VERIFY PRESCRIPTION PAYMENT & CONFIRM BOOKING (History Preserved)
// Endpoint: POST /user/nurse/prescription/verify-payment
const verifyPrescriptionPayment = async (req, res) => {
    try {
        const { appointmentId, requestId, razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body;

        if (!appointmentId || !razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
            return res.status(400).json({ success: false, message: "Missing payment verification parameters." });
        }

        const isVerified = verifyRazorpaySignature(razorpayOrderId, razorpayPaymentId, razorpaySignature);
        if (!isVerified) {
            return res.status(400).json({ success: false, message: "Invalid payment signature verification failed." });
        }

        const booking = await NurseBooking.findById(appointmentId);
        if (!booking) {
            return res.status(404).json({ success: false, message: "Booking document not found." });
        }

        const rzpDetails = await fetchAndMapRazorpayPayment(razorpayPaymentId, razorpaySignature);

        booking.status = 'Confirmed';
        booking.paymentStatus = 'Paid';
        booking.paymentMethod = 'Online';
        booking.paymentDetails = rzpDetails;
        await booking.save();

        // 🚨 HISTORY PRESERVATION FIX: Mark request as 'Completed' instead of deleting it!
        const targetRequestId = requestId || booking.prescriptionRequestId;
        if (targetRequestId && mongoose.isValidObjectId(targetRequestId)) {
            await NursingPrescriptionRequest.findByIdAndUpdate(targetRequestId, {
                $set: {
                    status: 'Completed',
                    selectedNurseId: booking.nurseId,
                    bookingId: booking._id
                }
            });
        }

        // Notify Nurse Bureau
        try {
            await notifyAdminsAndVendor(
                booking.nurseId,
                'nurse',
                "New Prescription Booking Confirmed!",
                `Paid Prescription booking #${booking.bookingId} has been confirmed. Please assign a nurse staff.`,
                { bookingId: booking._id.toString(), type: 'new_prescription_booking' }
            );
        } catch (e) {}

        res.json({
            success: true,
            message: "Payment verified, booking confirmed and prescription archived to history.",
            data: booking
        });

    } catch (error) {
        console.error("Verify Prescription Payment Error:", error);
        res.status(500).json({ success: false, message: error.message });
    }
};


module.exports = {
    uploadAndParsePrescription,
    broadcastPrescriptionRequest,
    getUserPrescriptionHistory,
    getRequestProposals,
    acceptProposalAndBook,
    verifyPrescriptionPayment
};